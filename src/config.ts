import "dotenv/config";
import { z } from "zod";

const bool = z
  .string()
  .optional()
  .transform((v) => (v ?? "").trim().toLowerCase() === "true");

const EnvSchema = z.object({
  PORT: z.coerce.number().int().positive().default(3000),
  PUBLIC_HOST: z.string().trim().optional().transform((v) => (v ? v.replace(/^https?:\/\//, "").replace(/\/$/, "") : undefined)),
  LOG_LEVEL: z.string().default("info"),

  TWILIO_ACCOUNT_SID: z.string().trim().optional(),
  TWILIO_AUTH_TOKEN: z.string().trim().optional(),
  TWILIO_PHONE_NUMBER: z.string().trim().optional(),
  FOLLOWUP_CHANNEL: z.enum(["sms", "whatsapp"]).default("sms"),
  TWILIO_WHATSAPP_FROM: z.string().default("whatsapp:+14155238886"),
  SKIP_TWILIO_SIGNATURE_VALIDATION: bool,

  ANTHROPIC_API_KEY: z.string().trim().optional(),
  CLAUDE_MODEL: z.string().default("claude-sonnet-4-6"),
  MOCK_LLM: bool,

  ELEVENLABS_MODEL: z.string().default("flash_v2_5"),

  DATABASE_PATH: z.string().default("./data/pushback.db"),
  CALL_ME_COOLDOWN_SECONDS: z.coerce.number().int().nonnegative().default(90),
  SILENCE_NUDGE_SECONDS: z.coerce.number().int().positive().default(12),
  MAX_CALL_MINUTES: z.coerce.number().int().positive().default(12),
});

export type Env = z.infer<typeof EnvSchema>;

export interface AppConfig extends Env {
  twilioConfigured: boolean;
  /** True when no Anthropic key is present or MOCK_LLM=true: a scripted engine stands in for Claude. */
  mockLlm: boolean;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid environment: ${issues}`);
  }
  const e = parsed.data;
  const placeholderSid = !e.TWILIO_ACCOUNT_SID || /x{10,}/i.test(e.TWILIO_ACCOUNT_SID);
  const twilioConfigured = Boolean(
    !placeholderSid && e.TWILIO_AUTH_TOKEN && e.TWILIO_AUTH_TOKEN !== "your_auth_token" && e.TWILIO_PHONE_NUMBER,
  );
  const hasKey = Boolean(e.ANTHROPIC_API_KEY && !e.ANTHROPIC_API_KEY.endsWith("..."));
  return { ...e, twilioConfigured, mockLlm: e.MOCK_LLM || !hasKey };
}
