import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AppConfig } from "../config.js";
import { logger, maskPhone } from "../logger.js";
import { SCENARIOS, VOICES, getScenario, voiceWithModel, clampPressure } from "../scenarios/library.js";
import type { Store } from "../state/db.js";
import type { TwilioGateway } from "../twilio/client.js";
import { publicUrl, verifyTwilioSignature } from "../twilio/signature.js";
import { conversationRelayTwiml, failureTwiml, hangupTwiml } from "../twilio/twiml.js";
import type { EventBus } from "./events.js";

export interface WebDeps {
  config: AppConfig;
  store: Store;
  bus: EventBus;
  gateway: TwilioGateway;
  engineLabel: string;
}

const E164 = /^\+[1-9]\d{6,14}$/;

function normalisePhone(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/[\s().-]/g, "");
  const withPlus = cleaned.startsWith("00") ? `+${cleaned.slice(2)}` : cleaned;
  return E164.test(withPlus) ? withPlus : null;
}

function twimlReply(reply: FastifyReply, xml: string): FastifyReply {
  return reply.type("text/xml; charset=utf-8").send(xml);
}

function hintsFor(scenarioId?: string): string {
  const base = ["Pushback", "Jules", "timeout", "coach", "harder", "call me back", "scorecard"];
  const s = getScenario(scenarioId);
  const words = s ? [...base, s.counterpart.name, ...s.hints] : [...base, ...SCENARIOS.map((x) => x.title)];
  return words.join(", ");
}

export function registerWebRoutes(app: FastifyInstance, deps: WebDeps): void {
  const { config, store, bus, gateway } = deps;
  const cooldown = new Map<string, number>();

  const guard = (req: FastifyRequest, reply: FastifyReply): boolean => {
    const check = verifyTwilioSignature(config, req, { scheme: "https" });
    if (!check.ok) {
      logger.warn({ url: req.url, reason: check.reason }, "twiml: rejected unsigned request");
      reply.code(403).send("invalid signature");
      return false;
    }
    return true;
  };

  // ---- Twilio webhooks --------------------------------------------------------

  const inbound = (req: FastifyRequest, reply: FastifyReply) => {
    if (!guard(req, reply)) return reply;
    const xml = conversationRelayTwiml({
      wsUrl: publicUrl(config, req, "/relay", "wss"),
      actionUrl: publicUrl(config, req, "/twiml/after"),
      voice: { voice: voiceWithModel("host", config.ELEVENLABS_MODEL), hints: hintsFor() },
      parameters: { mode: "inbound" },
      config,
    });
    return twimlReply(reply, xml);
  };
  app.post("/twiml/inbound", inbound);
  app.get("/twiml/inbound", inbound);

  const outbound = (req: FastifyRequest, reply: FastifyReply) => {
    if (!guard(req, reply)) return reply;
    const q = (req.query ?? {}) as Record<string, string | undefined>;
    const scenario = getScenario(q.scenario);
    if (!scenario) return twimlReply(reply, failureTwiml("Sorry, that rehearsal scene no longer exists. Please try again from the web page."));
    const mode = q.mode === "callback" ? "callback" : "judge";
    const parameters: Record<string, string> = { mode, scenario: scenario.id, pressure: String(clampPressure(q.pressure, 2)) };
    if (q.callback) parameters.callback = q.callback;
    const xml = conversationRelayTwiml({
      wsUrl: publicUrl(config, req, "/relay", "wss"),
      actionUrl: publicUrl(config, req, "/twiml/after"),
      voice: { voice: voiceWithModel("host", config.ELEVENLABS_MODEL), hints: hintsFor(scenario.id) },
      parameters,
      config,
    });
    return twimlReply(reply, xml);
  };
  app.post("/twiml/outbound", outbound);
  app.get("/twiml/outbound", outbound);

  app.post("/twiml/after", (req, reply) => {
    if (!guard(req, reply)) return reply;
    const body = (req.body ?? {}) as Record<string, string | undefined>;
    logger.info({ callSid: body.CallSid, handoff: body.HandoffData, status: body.CallStatus }, "relay session ended");
    return twimlReply(reply, hangupTwiml());
  });

  app.post("/twilio/status", (req, reply) => {
    if (!guard(req, reply)) return reply;
    const body = (req.body ?? {}) as Record<string, string | undefined>;
    const callSid = body.CallSid ?? "unknown";
    const status = body.CallStatus ?? "unknown";
    logger.info({ callSid, status, to: maskPhone(body.To) }, "call status");
    bus.publish({ type: "signal", callSid, note: `call ${status}`, at: new Date().toISOString() });
    if (["no-answer", "busy", "failed", "canceled"].includes(status)) {
      bus.publish({ type: "status", callSid, phase: "ended", mode: status, at: new Date().toISOString() });
    }
    return reply.code(204).send();
  });

  // ---- Judge-facing API --------------------------------------------------------

  app.get("/api/config", async () => ({
    phoneNumber: config.TWILIO_PHONE_NUMBER ?? null,
    twilioConfigured: gateway.enabled,
    mockLlm: config.mockLlm,
    engine: deps.engineLabel,
    followupChannel: config.FOLLOWUP_CHANNEL,
    scenarios: SCENARIOS.map((s) => ({
      id: s.id,
      title: s.title,
      tagline: s.tagline,
      featured: s.featured,
      counterpart: { name: s.counterpart.name, role: s.counterpart.role, voice: VOICES[s.counterpart.voice].texture },
      escalation: s.escalation ? { name: s.escalation.name, role: s.escalation.role } : null,
    })),
  }));

  app.post("/api/call-me", async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const phone = normalisePhone(body.phone);
    if (!phone) return reply.code(400).send({ ok: false, error: "Enter your number in international format, like +14155550123." });
    const scenario = getScenario(typeof body.scenario === "string" ? body.scenario : undefined) ?? SCENARIOS[0]!;
    const pressure = clampPressure(body.pressure, 2);

    if (!gateway.enabled) {
      return reply.code(503).send({ ok: false, error: "Outbound calling is not configured on this deployment. Dial the inbound number instead." });
    }

    const now = Date.now();
    const keys = [`phone:${phone}`, `ip:${req.ip}`];
    for (const key of keys) {
      const until = cooldown.get(key) ?? 0;
      if (until > now) {
        const wait = Math.ceil((until - now) / 1000);
        return reply.code(429).send({ ok: false, error: `Easy. Try again in ${wait} seconds.` });
      }
    }

    const looked = await gateway.lookup(phone);
    if (!looked.valid) return reply.code(400).send({ ok: false, error: "That number doesn't look reachable. Check the country code." });
    const to = looked.e164 ?? phone;

    const base = publicUrl(config, req, "");
    const twimlUrl = `${base}/twiml/outbound?mode=judge&scenario=${encodeURIComponent(scenario.id)}&pressure=${pressure}`;
    const result = await gateway.placeCall(to, twimlUrl, `${base}/twilio/status`);
    if (!result.ok) return reply.code(502).send({ ok: false, error: `Twilio couldn't place the call: ${result.error ?? "unknown error"}` });

    for (const key of keys) cooldown.set(key, now + config.CALL_ME_COOLDOWN_SECONDS * 1000);
    bus.publish({ type: "signal", callSid: result.sid!, note: `dialing ${maskPhone(to)} for ${scenario.title}`, at: new Date().toISOString() });
    return { ok: true, callSid: result.sid, scenario: scenario.title, counterpart: scenario.counterpart.name };
  });

  app.get("/api/events", (req, reply) => {
    const q = (req.query ?? {}) as Record<string, string | undefined>;
    const filter = q.callSid;
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    const write = (event: unknown) => res.write(`data: ${JSON.stringify(event)}\n\n`);
    for (const e of bus.recent(filter)) write(e);
    const unsubscribe = bus.subscribe((e) => {
      if (!filter || e.callSid === filter) write(e);
    });
    const heartbeat = setInterval(() => res.write(": ping\n\n"), 15_000);
    req.raw.on("close", () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  });

  app.get("/api/sessions", async () =>
    store.recentSessions(12).map((s) => ({
      id: s.id,
      callSid: s.call_sid,
      phone: maskPhone(s.phone),
      scenario: s.scenario_title,
      pressure: s.pressure,
      startedAt: s.started_at,
      endedAt: s.ended_at,
      turns: s.turns,
      score: s.scorecard?.score ?? null,
      headline: s.scorecard?.headline ?? null,
    })),
  );

  app.get("/healthz", async () => ({ ok: true, engine: deps.engineLabel, twilio: gateway.enabled, uptime: process.uptime() }));
}
