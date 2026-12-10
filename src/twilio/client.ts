import twilio from "twilio";
import type { AppConfig } from "../config.js";
import { logger, maskPhone } from "../logger.js";

export interface GatewayResult {
  ok: boolean;
  sid?: string;
  error?: string;
}

/**
 * Thin wrapper over the Twilio REST API used mid-call by tools (SMS/WhatsApp follow-ups)
 * and by the judge trigger + callback scheduler (outbound calls).
 * Degrades to dry-run logging when credentials are absent so the rest of the pipeline stays testable.
 */
export class TwilioGateway {
  private readonly client: ReturnType<typeof twilio> | null;

  constructor(private readonly config: AppConfig) {
    this.client = config.twilioConfigured ? twilio(config.TWILIO_ACCOUNT_SID!, config.TWILIO_AUTH_TOKEN!) : null;
  }

  get enabled(): boolean {
    return this.client !== null;
  }

  get fromNumber(): string {
    return this.config.TWILIO_PHONE_NUMBER ?? "";
  }

  async sendFollowup(to: string, body: string): Promise<GatewayResult> {
    const channel = this.config.FOLLOWUP_CHANNEL;
    if (!this.client) {
      logger.info({ to: maskPhone(to), channel, body }, "[dry-run] follow-up message");
      return { ok: false, error: "twilio-not-configured" };
    }
    try {
      const msg = await this.client.messages.create(
        channel === "whatsapp"
          ? { from: this.config.TWILIO_WHATSAPP_FROM, to: `whatsapp:${to}`, body }
          : { from: this.fromNumber, to, body },
      );
      logger.info({ to: maskPhone(to), channel, sid: msg.sid }, "follow-up sent");
      return { ok: true, sid: msg.sid };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      logger.warn({ to: maskPhone(to), channel, error }, "follow-up failed");
      return { ok: false, error };
    }
  }

  async placeCall(to: string, twimlUrl: string, statusCallbackUrl?: string): Promise<GatewayResult> {
    if (!this.client) {
      logger.info({ to: maskPhone(to), twimlUrl }, "[dry-run] outbound call");
      return { ok: false, error: "twilio-not-configured" };
    }
    try {
      const call = await this.client.calls.create({
        to,
        from: this.fromNumber,
        url: twimlUrl,
        method: "POST",
        timeout: 25,
        ...(statusCallbackUrl
          ? { statusCallback: statusCallbackUrl, statusCallbackMethod: "POST" as const, statusCallbackEvent: ["completed", "no-answer", "busy", "failed"] }
          : {}),
      });
      logger.info({ to: maskPhone(to), sid: call.sid }, "outbound call placed");
      return { ok: true, sid: call.sid };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      logger.warn({ to: maskPhone(to), error }, "outbound call failed");
      return { ok: false, error };
    }
  }

  /** Twilio Lookup v2: normalises and validates a number before we spend a call on it. */
  async lookup(phone: string): Promise<{ valid: boolean; e164?: string; country?: string }> {
    if (!this.client) return { valid: true, e164: phone };
    try {
      const res = await this.client.lookups.v2.phoneNumbers(phone).fetch();
      return { valid: res.valid !== false, e164: res.phoneNumber ?? phone, country: res.countryCode ?? undefined };
    } catch (err) {
      logger.warn({ error: err instanceof Error ? err.message : String(err) }, "lookup failed; continuing with raw number");
      return { valid: true, e164: phone };
    }
  }
}
