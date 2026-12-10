import Anthropic from "@anthropic-ai/sdk";
import { logger } from "../logger.js";
import type { CallSession } from "../relay/session.js";
import type { Scorecard } from "../state/db.js";
import type { TurnHooks, TurnOutcome, VoiceEngine } from "./engine.js";
import { STABLE_SYSTEM_PROMPT, buildSessionState } from "./prompt.js";
import { generateScorecard } from "./scorecard.js";
import { TOOL_DEFINITIONS, executeTool } from "./tools.js";

/** Voice turns are short by design; this cap keeps a runaway answer from tying up the line. */
const MAX_TOKENS_PER_TURN = 400;
const MAX_TOOL_ROUNDS = 5;

/**
 * Streams Claude's reply token-by-token straight into Twilio's TTS, executing tools mid-turn.
 * A manual loop (not the SDK tool runner) because every turn needs an AbortSignal wired to
 * ConversationRelay's interrupt event and per-token forwarding before the message completes.
 */
export class ClaudeVoiceEngine implements VoiceEngine {
  readonly label: string;

  constructor(
    private readonly client: Anthropic,
    private readonly model: string,
  ) {
    this.label = `claude:${model}`;
  }

  async runTurn(session: CallSession, hooks: TurnHooks): Promise<TurnOutcome> {
    const system: Anthropic.TextBlockParam[] = [
      { type: "text", text: STABLE_SYSTEM_PROMPT, cache_control: { type: "ephemeral" } },
      { type: "text", text: buildSessionState(session) },
    ];

    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      if (hooks.signal.aborted) return "aborted";
      const startedAt = Date.now();
      let firstTokenAt: number | null = null;
      let spoken = "";

      const stream = this.client.messages.stream(
        {
          model: this.model,
          max_tokens: MAX_TOKENS_PER_TURN,
          system,
          tools: TOOL_DEFINITIONS,
          messages: session.messages,
        },
        { signal: hooks.signal },
      );

      stream.on("text", (delta) => {
        if (hooks.signal.aborted) return;
        if (firstTokenAt === null) firstTokenAt = Date.now();
        spoken += delta;
        hooks.onToken(delta);
      });

      let message: Anthropic.Message;
      try {
        message = await stream.finalMessage();
      } catch (err) {
        if (hooks.signal.aborted || err instanceof Anthropic.APIUserAbortError) {
          session.commitPartialAssistant(spoken);
          return "aborted";
        }
        if (err instanceof Anthropic.RateLimitError) {
          logger.warn({ callSid: session.callSid }, "claude: rate limited");
        } else if (err instanceof Anthropic.APIError) {
          logger.error({ callSid: session.callSid, status: err.status, error: err.message }, "claude: API error");
        } else {
          logger.error({ callSid: session.callSid, error: err instanceof Error ? err.message : String(err) }, "claude: stream failed");
        }
        return "error";
      }

      logger.debug(
        {
          callSid: session.callSid,
          ttftMs: firstTokenAt === null ? null : firstTokenAt - startedAt,
          totalMs: Date.now() - startedAt,
          stop: message.stop_reason,
          cacheRead: message.usage.cache_read_input_tokens,
          cacheWrite: message.usage.cache_creation_input_tokens,
        },
        "claude: turn complete",
      );

      session.messages.push({ role: "assistant", content: message.content });
      if (spoken.trim()) session.recordAgentText(spoken.trim());
      hooks.onTalkCycleEnd();

      if (message.stop_reason === "refusal") {
        logger.warn({ callSid: session.callSid }, "claude: refusal stop reason");
        return "done";
      }
      if (message.stop_reason !== "tool_use") return "done";

      const toolUses = message.content.filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
      if (toolUses.length === 0) return "done";

      const results: Anthropic.ToolResultBlockParam[] = [];
      for (const tool of toolUses) {
        hooks.onToolCall(tool.name, tool.input);
        let result: string;
        try {
          result = await executeTool(tool.name, tool.input, { session });
        } catch (err) {
          result = `Tool failed: ${err instanceof Error ? err.message : String(err)}. Tell the caller briefly and continue.`;
          logger.error({ callSid: session.callSid, tool: tool.name, error: result }, "tool execution failed");
        }
        hooks.onToolResult(tool.name, result);
        results.push({ type: "tool_result", tool_use_id: tool.id, content: result, ...(result.startsWith("INVALID_INPUT") ? { is_error: true } : {}) });
      }
      session.messages.push({ role: "user", content: results });
      if (hooks.signal.aborted) return "aborted";
    }
    return "done";
  }

  scorecard(session: CallSession): Promise<Scorecard> {
    return generateScorecard(this.client, this.model, session);
  }
}
