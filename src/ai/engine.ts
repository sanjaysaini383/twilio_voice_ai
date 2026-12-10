import type { CallSession } from "../relay/session.js";
import type { Scorecard } from "../state/db.js";

export interface TurnHooks {
  signal: AbortSignal;
  onToken(token: string): void;
  /** Called after each assistant message's spoken text completes (before tools run). */
  onTalkCycleEnd(): void;
  onToolCall(name: string, input: unknown): void;
  onToolResult(name: string, result: string): void;
}

export type TurnOutcome = "done" | "aborted" | "error";

/** A conversational engine that turns the session history into spoken tokens and tool calls. */
export interface VoiceEngine {
  readonly label: string;
  runTurn(session: CallSession, hooks: TurnHooks): Promise<TurnOutcome>;
  scorecard(session: CallSession): Promise<Scorecard>;
}
