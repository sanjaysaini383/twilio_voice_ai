import twilio from "twilio";
import type { FastifyRequest } from "fastify";
import type { AppConfig } from "../config.js";

/** Public host Twilio used to reach us: PUBLIC_HOST wins, then forwarded headers, then Host. */
export function publicHost(config: Pick<AppConfig, "PUBLIC_HOST">, req: FastifyRequest): string {
  if (config.PUBLIC_HOST) return config.PUBLIC_HOST;
  const fwd = req.headers["x-forwarded-host"];
  const host = (Array.isArray(fwd) ? fwd[0] : fwd) ?? req.headers.host ?? `localhost:${process.env.PORT ?? 3000}`;
  return host.split(",")[0]!.trim();
}

export function publicUrl(config: Pick<AppConfig, "PUBLIC_HOST">, req: FastifyRequest, path: string, scheme: "https" | "wss" = "https"): string {
  const host = publicHost(config, req);
  const local = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host);
  const s = local ? (scheme === "https" ? "http" : "ws") : scheme;
  return `${s}://${host}${path}`;
}

/**
 * Validates X-Twilio-Signature for both HTTP webhooks (form body) and the WebSocket upgrade request.
 * Twilio signs the exact URL it requested plus the sorted POST params.
 */
export function verifyTwilioSignature(
  config: Pick<AppConfig, "PUBLIC_HOST" | "TWILIO_AUTH_TOKEN" | "SKIP_TWILIO_SIGNATURE_VALIDATION">,
  req: FastifyRequest,
  opts: { scheme: "https" | "wss" },
): { ok: boolean; reason?: string } {
  if (config.SKIP_TWILIO_SIGNATURE_VALIDATION) return { ok: true };
  if (!config.TWILIO_AUTH_TOKEN) return { ok: false, reason: "TWILIO_AUTH_TOKEN not configured" };

  const header = req.headers["x-twilio-signature"];
  const signature = Array.isArray(header) ? header[0] : header;
  if (!signature) return { ok: false, reason: "missing X-Twilio-Signature" };

  const url = publicUrl(config, req, req.url, opts.scheme);
  const params = req.method === "POST" && req.body && typeof req.body === "object" ? (req.body as Record<string, string>) : {};

  // Twilio may have signed either the https:// or wss:// form of the relay URL; accept both.
  const candidates = opts.scheme === "wss" ? [url, url.replace(/^wss:/, "https:").replace(/^ws:/, "http:")] : [url];
  const ok = candidates.some((u) => twilio.validateRequest(config.TWILIO_AUTH_TOKEN!, signature, u, params));
  return ok ? { ok: true } : { ok: false, reason: `signature mismatch for ${url}` };
}

// ---- host tracking for out-of-request work (the callback scheduler) --------------

let lastSeenHost: string | null = null;

/** Remember the public host from any inbound request so background jobs can build absolute URLs. */
export function rememberHost(config: Pick<AppConfig, "PUBLIC_HOST">, req: FastifyRequest): void {
  const host = publicHost(config, req);
  if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)) lastSeenHost = host;
}

export function resolvePublicBaseUrl(config: Pick<AppConfig, "PUBLIC_HOST">): string | null {
  const host = config.PUBLIC_HOST ?? lastSeenHost;
  return host ? `https://${host}` : null;
}
