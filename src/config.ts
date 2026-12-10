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

  // Any OpenAI-compatible chat completions provider (Groq, Gemini, OpenRouter, Ollama, ...)
  LLM_PROVIDER: z.enum(["anthropic", "openai", "mock", ""]).default(""),
  LLM_BASE_URL: z.string().trim().optional().transform((v) => (v ? v.replace(/\/+$/, "") : undefined)),
  LLM_API_KEY: z.string().trim().optional(),
  LLM_MODEL: z.string().trim().optional(),
  LLM_EXTRA_BODY: z.string().trim().optional(),

  ELEVENLABS_MODEL: z.string().default("flash_v2_5"),

  DATABASE_PATH: z.string().default("./data/pushback.db"),
  CALL_ME_COOLDOWN_SECONDS: z.coerce.number().int().nonnegative().default(90),
  SILENCE_NUDGE_SECONDS: z.coerce.number().int().positive().default(12),
  MAX_CALL_MINUTES: z.coerce.number().int().positive().default(12),
});

export type Env = z.infer<typeof EnvSchema>;

export type EngineProvider = "anthropic" | "openai" | "mock";

export interface AppConfig extends Env {
  twilioConfigured: boolean;
  /** Which conversational engine runs the call. Resolved from LLM_PROVIDER, else from whichever credentials are present. */
  engineProvider: EngineProvider;
  /** True when a scripted engine stands in for a real model. */
  mockLlm: boolean;
  /** Parsed LLM_EXTRA_BODY, merged into every OpenAI-compatible request (e.g. {"reasoning_effort":"none"}). */
  llmExtraBody: Record<string, unknown>;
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
  const hasAnthropicKey = Boolean(e.ANTHROPIC_API_KEY && !e.ANTHROPIC_API_KEY.endsWith("..."));
  const hasOpenAiCompatible = Boolean(e.LLM_BASE_URL || e.LLM_API_KEY);

  let engineProvider: EngineProvider;
  if (e.MOCK_LLM || e.LLM_PROVIDER === "mock") engineProvider = "mock";
  else if (e.LLM_PROVIDER === "anthropic") engineProvider = "anthropic";
  else if (e.LLM_PROVIDER === "openai") engineProvider = "openai";
  else if (hasAnthropicKey) engineProvider = "anthropic";
  else if (hasOpenAiCompatible) engineProvider = "openai";
  else engineProvider = "mock";

  if (engineProvider === "openai" && !e.LLM_BASE_URL) {
    throw new Error("LLM_PROVIDER=openai needs LLM_BASE_URL (e.g. https://api.groq.com/openai/v1)");
  }

  let llmExtraBody: Record<string, unknown> = {};
  if (e.LLM_EXTRA_BODY) {
    try {
      const parsed = JSON.parse(e.LLM_EXTRA_BODY) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) llmExtraBody = parsed as Record<string, unknown>;
      else throw new Error("not an object");
    } catch (err) {
      throw new Error(`LLM_EXTRA_BODY must be a JSON object: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return { ...e, twilioConfigured, engineProvider, mockLlm: engineProvider === "mock", llmExtraBody };
}
