import type { FastifyInstance } from "fastify";
import type { WebSocket } from "ws";
// Importing the plugin types pulls in its Fastify route augmentation (websocket: true).
import type {} from "@fastify/websocket";
import type { VoiceEngine } from "../ai/engine.js";
import { logger } from "../logger.js";
import { verifyTwilioSignature } from "../twilio/signature.js";
import { Conversation } from "./conversation.js";
import { CallSession, type SessionDeps } from "./session.js";
import { parseInbound, type RelayOutbound, type RelayTransport, type SetupMessage } from "./types.js";

class SocketTransport implements RelayTransport {
  constructor(private readonly ws: WebSocket) {}
  get open(): boolean {
    return this.ws.readyState === this.ws.OPEN;
  }
  send(message: RelayOutbound): void {
    if (!this.open) return;
    this.ws.send(JSON.stringify(message));
  }
  close(): void {
    if (this.open) this.ws.close();
  }
}

export interface RelayDeps extends SessionDeps {
  engine: VoiceEngine;
}

/**
 * WebSocket endpoint Twilio ConversationRelay connects to. One socket per call.
 * Messages: setup -> prompt / interrupt / dtmf / info / error. Reconnects re-attach to the live session.
 */
export function registerRelayRoute(app: FastifyInstance, deps: RelayDeps): void {
  const live = new Map<string, Conversation>();

  app.get("/relay", { websocket: true }, (socket, req) => {
    const check = verifyTwilioSignature(deps.config, req, { scheme: "wss" });
    if (!check.ok) {
      logger.warn({ reason: check.reason, ip: req.ip }, "relay: rejected unsigned websocket");
      socket.close(1008, "invalid signature");
      return;
    }

    const transport = new SocketTransport(socket);
    let conversation: Conversation | null = null;

    socket.on("message", (raw: Buffer | string) => {
      const msg = parseInbound(raw);
      if (!msg) {
        logger.warn("relay: unparseable message");
        return;
      }

      if (msg.type === "setup") {
        conversation = onSetup(msg, transport);
        return;
      }
      if (!conversation) {
        logger.warn({ type: msg.type }, "relay: message before setup");
        return;
      }
      switch (msg.type) {
        case "prompt":
          logger.info({ callSid: conversation.session.callSid, text: msg.voicePrompt, last: msg.last }, "caller");
          conversation.handlePrompt(msg);
          break;
        case "interrupt":
          logger.info({ callSid: conversation.session.callSid, afterMs: msg.durationUntilInterruptMs }, "interrupt");
          conversation.handleInterrupt(msg);
          break;
        case "dtmf":
          logger.info({ callSid: conversation.session.callSid, digit: msg.digit }, "dtmf");
          conversation.handleDtmf(msg);
          break;
        case "info":
          logger.debug({ name: msg.name }, "relay info");
          break;
        case "error":
          logger.error({ callSid: conversation.session.callSid, description: msg.description }, "relay error");
          break;
      }
    });

    socket.on("close", () => {
      if (!conversation) return;
      const { session } = conversation;
      if (session.finalized) return;
      // Give applicationReconnect a window to re-attach before treating the call as over.
      setTimeout(() => {
        if (session.isOpen) return;
        live.delete(session.sessionId);
        conversation?.handleSocketClosed();
      }, 12_000);
    });

    socket.on("error", (err: Error) => {
      logger.error({ error: err.message }, "relay socket error");
    });

    function onSetup(setup: SetupMessage, t: SocketTransport): Conversation {
      if (setup.connectionType === "reconnect") {
        const existing = live.get(setup.sessionId);
        if (existing) {
          existing.session.attach(t);
          deps.bus.publish({ type: "status", callSid: setup.callSid, phase: "reconnected", mode: existing.session.mode, at: new Date().toISOString() });
          logger.info({ callSid: setup.callSid, attempt: setup.reconnectAttempt }, "relay: reconnected to live session");
          return existing;
        }
      }
      const session = new CallSession(setup, t, deps);
      const convo = new Conversation(session, deps.engine);
      live.set(setup.sessionId, convo);
      deps.bus.publish({ type: "status", callSid: session.callSid, phase: "connected", mode: session.mode, speaker: session.speaker, at: new Date().toISOString() });
      convo.start();
      return convo;
    }
  });
}
