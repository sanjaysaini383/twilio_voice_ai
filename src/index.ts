import path from "node:path";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import Fastify from "fastify";
import formbody from "@fastify/formbody";
import fastifyStatic from "@fastify/static";
import websocket from "@fastify/websocket";
import { ClaudeVoiceEngine } from "./ai/claude.js";
import type { VoiceEngine } from "./ai/engine.js";
import { MockVoiceEngine } from "./ai/mock.js";
import { OpenAICompatibleEngine } from "./ai/openai-compatible.js";
import { loadConfig } from "./config.js";
import { logger } from "./logger.js";
import { registerRelayRoute } from "./relay/handler.js";
import { startCallbackScheduler } from "./scheduler/callbacks.js";
import { Store } from "./state/db.js";
import { TwilioGateway } from "./twilio/client.js";
import { rememberHost } from "./twilio/signature.js";
import { EventBus } from "./web/events.js";
import { registerWebRoutes } from "./web/routes.js";

const here = path.dirname(fileURLToPath(import.meta.url));

function buildEngine(config: ReturnType<typeof loadConfig>): VoiceEngine {
  switch (config.engineProvider) {
    case "anthropic":
      // With no key the SDK resolves ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN or an `ant auth login` profile on its own.
      return new ClaudeVoiceEngine(config.ANTHROPIC_API_KEY ? new Anthropic({ apiKey: config.ANTHROPIC_API_KEY }) : new Anthropic(), config.CLAUDE_MODEL);
    case "openai":
      return new OpenAICompatibleEngine({
        baseUrl: config.LLM_BASE_URL!,
        apiKey: config.LLM_API_KEY,
        model: config.LLM_MODEL ?? "llama-3.3-70b-versatile",
        extraBody: config.llmExtraBody,
      });
    default:
      return new MockVoiceEngine();
  }
}

async function main(): Promise<void> {
  const config = loadConfig();
  const store = new Store(config.DATABASE_PATH);
  const bus = new EventBus();
  const gateway = new TwilioGateway(config);
  const engine: VoiceEngine = buildEngine(config);

  if (config.mockLlm) logger.warn("No model credentials found (or MOCK_LLM=true): a scripted engine is standing in. Set ANTHROPIC_API_KEY or LLM_BASE_URL + LLM_API_KEY.");
  if (!gateway.enabled) logger.warn("Twilio credentials missing: outbound calls and texts run in dry-run mode");
  if (config.SKIP_TWILIO_SIGNATURE_VALIDATION) logger.warn("SKIP_TWILIO_SIGNATURE_VALIDATION=true: webhooks and the relay socket accept unsigned requests");

  // Fastify keeps its own logger off; every module logs through src/logger.ts so one pino stream carries call, tool and HTTP events.
  const app = Fastify({ logger: false, trustProxy: true });
  app.addHook("onRequest", async (req) => rememberHost(config, req));
  await app.register(websocket, { options: { maxPayload: 1 << 20 } });
  await app.register(formbody);
  await app.register(fastifyStatic, { root: path.join(here, "..", "public"), prefix: "/" });

  registerRelayRoute(app, { config, store, bus, gateway, engine });
  registerWebRoutes(app, { config, store, bus, gateway, engineLabel: engine.label });
  const stopScheduler = startCallbackScheduler({ config, store, gateway, bus });

  const shutdown = async (signal: string) => {
    logger.info({ signal }, "shutting down");
    stopScheduler();
    await app.close();
    store.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  await app.listen({ port: config.PORT, host: "0.0.0.0" });
  logger.info(
    { port: config.PORT, engine: engine.label, twilio: gateway.enabled, publicHost: config.PUBLIC_HOST ?? "(from request Host header)" },
    "Pushback is listening",
  );
}

main().catch((err) => {
  logger.fatal({ error: err instanceof Error ? err.stack ?? err.message : String(err) }, "failed to start");
  process.exit(1);
});
