import type { AppConfig } from "../config.js";
import { logger, maskPhone } from "../logger.js";
import type { Store } from "../state/db.js";
import type { TwilioGateway } from "../twilio/client.js";
import { resolvePublicBaseUrl } from "../twilio/signature.js";
import type { EventBus } from "../web/events.js";

export interface SchedulerDeps {
  config: AppConfig;
  store: Store;
  gateway: TwilioGateway;
  bus: EventBus;
}

/**
 * Places the outbound "round two" calls that callers schedule mid-call with the schedule_callback tool.
 * Polls SQLite every few seconds; each due row becomes a Twilio call whose TwiML points at /twiml/outbound.
 */
export function startCallbackScheduler(deps: SchedulerDeps, intervalMs = 10_000): () => void {
  const { store, gateway, config, bus } = deps;
  let running = false;

  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const due = store.dueCallbacks();
      if (due.length === 0) return;
      const base = resolvePublicBaseUrl(config);
      for (const cb of due) {
        if (!gateway.enabled || !base) {
          store.markCallback(cb.id, "skipped");
          logger.warn({ id: cb.id, phone: maskPhone(cb.phone) }, "callback skipped: Twilio not configured or public host unknown");
          continue;
        }
        const params = new URLSearchParams({ mode: "callback", scenario: cb.scenario_id ?? "raise", callback: cb.id });
        const result = await gateway.placeCall(cb.phone, `${base}/twiml/outbound?${params.toString()}`, `${base}/twilio/status`);
        store.markCallback(cb.id, result.ok ? "placed" : "failed", result.sid ?? null);
        if (result.ok && result.sid) {
          bus.publish({ type: "signal", callSid: result.sid, note: `round two call placed to ${maskPhone(cb.phone)}`, at: new Date().toISOString() });
        }
      }
    } catch (err) {
      logger.error({ error: err instanceof Error ? err.message : String(err) }, "callback scheduler tick failed");
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => void tick(), intervalMs);
  timer.unref();
  void tick();
  return () => clearInterval(timer);
}
