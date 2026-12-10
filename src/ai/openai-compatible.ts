import type Anthropic from "@anthropic-ai/sdk";
import { logger } from "../logger.js";
import type { CallSession } from "../relay/session.js";
import type { Scorecard } from "../state/db.js";
import type { TurnHooks, TurnOutcome, VoiceEngine } from "./engine.js";
import { STABLE_SYSTEM_PROMPT, buildSessionState } from "./prompt.js";
import { SCORECARD_SYSTEM, ScorecardSchema, buildScorecardUserPrompt, heuristicScorecard } from "./scorecard.js";
import { TOOL_DEFINITIONS, executeTool } from "./tools.js";

/**
 * Voice engine for any provider that speaks the OpenAI chat-completions protocol:
 * Groq, Google Gemini (OpenAI compatibility endpoint), OpenRouter, Together, Mistral, a local Ollama, and so on.
 * Uses fetch directly so the project carries no extra dependency and no provider lock-in.
 *
 * Conversation history stays in the Anthropic block format the rest of the app uses (tool_use / tool_result blocks),
 * and is translated to chat-completions messages per request. Barge-in history repair therefore works identically.
 */

export interface OpenAICompatibleOptions {
  baseUrl: string;
  apiKey?: string;
  model: string;
  extraBody?: Record<string, unknown>;
  label?: string;
}

interface ChatToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

type ChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ChatToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

const MAX_TOKENS_PER_TURN = 400;
const MAX_TOOL_ROUNDS = 5;
const REQUEST_TIMEOUT_MS = 45_000;

function blockText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (b && typeof b === "object" && (b as { type?: string }).type === "text" ? String((b as { text?: string }).text ?? "") : ""))
      .join("");
  }
  return "";
}

/** Anthropic-shaped history -> chat-completions messages. */
export function toChatMessages(system: string, history: Anthropic.MessageParam[]): ChatMessage[] {
  const out: ChatMessage[] = [{ role: "system", content: system }];
  for (const msg of history) {
    if (msg.role === "user") {
      if (typeof msg.content === "string") {
        out.push({ role: "user", content: msg.content });
        continue;
      }
      const texts: string[] = [];
      for (const block of msg.content) {
        if (block.type === "tool_result") {
          out.push({ role: "tool", tool_call_id: block.tool_use_id, content: blockText(block.content) || "(no output)" });
        } else if (block.type === "text") {
          texts.push(block.text);
        }
      }
      if (texts.length) out.push({ role: "user", content: texts.join("\n") });
      continue;
    }
    // assistant
    if (typeof msg.content === "string") {
      out.push({ role: "assistant", content: msg.content });
      continue;
    }
    const text: string[] = [];
    const toolCalls: ChatToolCall[] = [];
    for (const block of msg.content) {
      if (block.type === "text") text.push(block.text);
      else if (block.type === "tool_use") {
        toolCalls.push({ id: block.id, type: "function", function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) } });
      }
    }
    out.push({ role: "assistant", content: text.join("") || null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) });
  }
  return out;
}

const CHAT_TOOLS = TOOL_DEFINITIONS.map((t) => ({
  type: "function" as const,
  function: { name: t.name, description: t.description ?? "", parameters: t.input_schema },
}));

interface PendingToolCall {
  id: string;
  name: string;
  arguments: string;
}

function parseArguments(raw: string): { ok: true; value: unknown } | { ok: false } {
  if (!raw.trim()) return { ok: true, value: {} };
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false };
  }
}

function labelFor(baseUrl: string, model: string): string {
  try {
    const host = new URL(baseUrl).hostname;
    const vendor = host.includes("groq") ? "groq" : host.includes("googleapis") ? "gemini" : host.includes("openrouter") ? "openrouter" : host.includes("localhost") || host.startsWith("127.") ? "local" : host.split(".").slice(-2, -1)[0] ?? host;
    return `${vendor}:${model}`;
  } catch {
    return `openai-compatible:${model}`;
  }
}

export class OpenAICompatibleEngine implements VoiceEngine {
  readonly label: string;
  private readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private readonly model: string;
  private readonly extraBody: Record<string, unknown>;

  constructor(opts: OpenAICompatibleOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.apiKey = opts.apiKey;
    this.model = opts.model;
    this.extraBody = opts.extraBody ?? {};
    this.label = opts.label ?? labelFor(this.baseUrl, this.model);
  }

  private headers(): Record<string, string> {
    return {
      "content-type": "application/json",
      ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
    };
  }

  async runTurn(session: CallSession, hooks: TurnHooks): Promise<TurnOutcome> {
    const system = `${STABLE_SYSTEM_PROMPT}\n\n${buildSessionState(session)}`;

    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      if (hooks.signal.aborted) return "aborted";
      const messages = toChatMessages(system, session.messages);
      const startedAt = Date.now();
      let firstTokenAt: number | null = null;
      let spoken = "";
      const pending = new Map<number, PendingToolCall>();
      let finishReason: string | null = null;

      let response: Response;
      try {
        response = await fetch(`${this.baseUrl}/chat/completions`, {
          method: "POST",
          headers: this.headers(),
          signal: AbortSignal.any([hooks.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
          body: JSON.stringify({
            model: this.model,
            messages,
            tools: CHAT_TOOLS,
            tool_choice: "auto",
            stream: true,
            max_tokens: MAX_TOKENS_PER_TURN,
            ...this.extraBody,
          }),
        });
      } catch (err) {
        if (hooks.signal.aborted) {
          session.commitPartialAssistant(spoken);
          return "aborted";
        }
        logger.error({ callSid: session.callSid, error: err instanceof Error ? err.message : String(err) }, "llm: request failed");
        return "error";
      }

      if (!response.ok || !response.body) {
        const detail = await response.text().catch(() => "");
        logger.error({ callSid: session.callSid, status: response.status, detail: detail.slice(0, 400) }, "llm: non-OK response");
        return "error";
      }

      try {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        streaming: while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let newline: number;
          while ((newline = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, newline).trim();
            buffer = buffer.slice(newline + 1);
            if (!line.startsWith("data:")) continue;
            const payload = line.slice(5).trim();
            if (payload === "[DONE]") break streaming;
            let chunk: {
              choices?: Array<{
                delta?: { content?: string | null; tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }> };
                finish_reason?: string | null;
              }>;
              error?: { message?: string };
            };
            try {
              chunk = JSON.parse(payload);
            } catch {
              continue;
            }
            if (chunk.error) throw new Error(chunk.error.message ?? "provider error");
            const choice = chunk.choices?.[0];
            if (!choice) continue;
            const delta = choice.delta ?? {};
            if (delta.content) {
              if (firstTokenAt === null) firstTokenAt = Date.now();
              spoken += delta.content;
              hooks.onToken(delta.content);
            }
            for (const tc of delta.tool_calls ?? []) {
              const idx = tc.index ?? 0;
              const existing = pending.get(idx) ?? { id: tc.id ?? `call_${round}_${idx}_${Date.now().toString(36)}`, name: "", arguments: "" };
              if (tc.id) existing.id = tc.id;
              if (tc.function?.name) existing.name = tc.function.name;
              if (tc.function?.arguments) existing.arguments += tc.function.arguments;
              pending.set(idx, existing);
            }
            if (choice.finish_reason) finishReason = choice.finish_reason;
          }
        }
      } catch (err) {
        if (hooks.signal.aborted) {
          session.commitPartialAssistant(spoken);
          return "aborted";
        }
        logger.error({ callSid: session.callSid, error: err instanceof Error ? err.message : String(err) }, "llm: stream failed");
        if (spoken.trim()) {
          session.messages.push({ role: "assistant", content: spoken.trim() });
          session.recordAgentText(spoken.trim());
          hooks.onTalkCycleEnd();
          return "done";
        }
        return "error";
      }

      logger.debug(
        { callSid: session.callSid, ttftMs: firstTokenAt === null ? null : firstTokenAt - startedAt, totalMs: Date.now() - startedAt, finish: finishReason, tools: pending.size },
        "llm: turn complete",
      );

      const toolCalls = [...pending.values()].filter((t) => t.name);
      const content: Anthropic.ContentBlockParam[] = [];
      if (spoken.trim()) content.push({ type: "text", text: spoken });
      const parsedCalls: Array<{ call: PendingToolCall; input: unknown; valid: boolean }> = toolCalls.map((call) => {
        const parsed = parseArguments(call.arguments);
        return { call, input: parsed.ok ? parsed.value : {}, valid: parsed.ok };
      });
      for (const { call, input } of parsedCalls) {
        content.push({ type: "tool_use", id: call.id, name: call.name, input: (input && typeof input === "object" ? input : {}) as Record<string, unknown> });
      }
      if (content.length === 0) return "done";
      session.messages.push({ role: "assistant", content });
      if (spoken.trim()) session.recordAgentText(spoken.trim());
      hooks.onTalkCycleEnd();

      if (parsedCalls.length === 0) return "done";

      const results: Anthropic.ToolResultBlockParam[] = [];
      for (const { call, input, valid } of parsedCalls) {
        hooks.onToolCall(call.name, input);
        let result: string;
        if (!valid) {
          result = "INVALID_INPUT: tool arguments were not valid JSON. Call the tool again with well-formed arguments.";
        } else {
          try {
            result = await executeTool(call.name, input, { session });
          } catch (err) {
            result = `Tool failed: ${err instanceof Error ? err.message : String(err)}. Tell the caller briefly and continue.`;
            logger.error({ callSid: session.callSid, tool: call.name, error: result }, "tool execution failed");
          }
        }
        hooks.onToolResult(call.name, result);
        results.push({ type: "tool_result", tool_use_id: call.id, content: result, ...(result.startsWith("INVALID_INPUT") ? { is_error: true } : {}) });
      }
      session.messages.push({ role: "user", content: results });
      if (hooks.signal.aborted) return "aborted";
    }
    return "done";
  }

  async scorecard(session: CallSession): Promise<Scorecard> {
    const messages: ChatMessage[] = [
      { role: "system", content: `${SCORECARD_SYSTEM} Respond with a single JSON object with keys score (integer 0-100), headline, strengths (array of 1-2 strings), weak_spots (array of 1-2 strings), best_line, line_to_try, next_pressure (integer 1-5) and nothing else.` },
      { role: "user", content: buildScorecardUserPrompt(session) },
    ];
    const attempt = async (withFormat: boolean): Promise<Scorecard | null> => {
      const res = await fetch(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: this.headers(),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        body: JSON.stringify({
          model: this.model,
          messages,
          max_tokens: 1200,
          ...(withFormat ? { response_format: { type: "json_object" } } : {}),
          ...this.extraBody,
        }),
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => "");
        logger.warn({ status: res.status, detail: detail.slice(0, 300), withFormat }, "scorecard: provider rejected request");
        return null;
      }
      const data = (await res.json()) as { choices?: Array<{ message?: { content?: string | null } }> };
      const text = data.choices?.[0]?.message?.content ?? "";
      const match = text.match(/\{[\s\S]*\}/);
      if (!match) return null;
      const parsed = ScorecardSchema.safeParse(JSON.parse(match[0]));
      return parsed.success ? parsed.data : null;
    };
    try {
      return (await attempt(true)) ?? (await attempt(false)) ?? heuristicScorecard(session);
    } catch (err) {
      logger.warn({ error: err instanceof Error ? err.message : String(err) }, "scorecard: failed, using heuristic");
      return heuristicScorecard(session);
    }
  }
}
