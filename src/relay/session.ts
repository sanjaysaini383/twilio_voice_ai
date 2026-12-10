import type Anthropic from "@anthropic-ai/sdk";
import type { AppConfig } from "../config.js";
import { logger, maskPhone } from "../logger.js";
import type { Counterpart, Scenario, VoiceKey } from "../scenarios/library.js";
import { VOICES, voiceWithModel } from "../scenarios/library.js";
import type { CallerRow, SessionRow, Store, TranscriptEntry } from "../state/db.js";
import type { TwilioGateway } from "../twilio/client.js";
import type { EventBus } from "../web/events.js";
import type { RelayTransport, SetupMessage } from "./types.js";

export type Mode = "host" | "scene" | "coach" | "ending";

export interface SessionDeps {
  config: AppConfig;
  store: Store;
  bus: EventBus;
  gateway: TwilioGateway;
}

export interface CallerSignals {
  interruptions: number;
  fillerWords: number;
  callerWords: number;
  callerTurns: number;
  totalResponseDelayMs: number;
  nudges: number;
}

const INTERRUPT_MARKER = " [cut off here]";

/** Rough TTS pacing used to time hang-ups and silence timers: ~2.6 words per second plus start-up. */
export function estimateSpeechMs(text: string): number {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  return Math.min(12_000, 900 + words * 380);
}

/**
 * One live phone call. Owns the conversation history sent to Claude, the transcript persisted to SQLite,
 * the behavioural signals, and the socket back to Twilio. Everything the tools and the engine touch goes through here.
 */
export class CallSession {
  readonly sessionId: string;
  readonly callSid: string;
  readonly phone: string;
  readonly direction: string;
  readonly customParameters: Record<string, string>;
  readonly startedAt = Date.now();

  mode: Mode = "host";
  scenario: Scenario | undefined;
  counterpart: Counterpart | undefined;
  pressure = 2;

  readonly messages: Anthropic.MessageParam[] = [];
  readonly transcript: TranscriptEntry[] = [];
  readonly signals: CallerSignals = { interruptions: 0, fillerWords: 0, callerWords: 0, callerTurns: 0, totalResponseDelayMs: 0, nudges: 0 };

  caller: CallerRow;
  history: SessionRow[];
  record: SessionRow;

  /** Name of the persona currently speaking (drives transcript labels and the dashboard). */
  speaker: string = VOICES.host.label;
  currentVoice: VoiceKey = "host";

  endRequested = false;
  ended = false;
  finalized = false;
  /** Set when the caller interrupts mid-generation so the partial turn can be committed faithfully. */
  pendingInterruptUtterance: string | null = null;
  /** True once the interrupted flag should be attached to the next caller turn. */
  interruptedLastTurn: { afterMs: number } | null = null;
  lastAgentDoneAt: number | null = null;
  wrapUpWarned = false;

  private cycleTokens = 0;
  private transport: RelayTransport;

  constructor(setup: SetupMessage, transport: RelayTransport, readonly deps: SessionDeps) {
    this.sessionId = setup.sessionId;
    this.callSid = setup.callSid;
    this.direction = setup.direction ?? "inbound";
    this.customParameters = setup.customParameters ?? {};
    // For outbound (judge / callback) calls the human is the "to" party.
    const outbound = this.direction.startsWith("outbound");
    this.phone = (outbound ? setup.to : setup.from) ?? "unknown";
    this.transport = transport;

    // The Messages API requires the first turn to be a user turn; scripted openings are assistant turns,
    // so the history starts with a one-line operator note describing how the call began.
    this.messages.push({ role: "user", content: `[call connected: ${this.direction} call, mode ${this.customParameters.mode ?? "inbound"}]` });
    this.caller = deps.store.touchCaller(this.phone, setup.callerName ?? null);
    this.history = deps.store.recentSessionsForPhone(this.phone, 3);
    this.record = deps.store.createSession({ callSid: this.callSid, phone: this.phone, direction: this.direction });
    logger.info({ callSid: this.callSid, phone: maskPhone(this.phone), direction: this.direction, params: this.customParameters }, "session created");
  }

  attach(transport: RelayTransport): void {
    this.transport = transport;
  }

  get isOpen(): boolean {
    return this.transport.open && !this.ended;
  }

  get elapsedMs(): number {
    return Date.now() - this.startedAt;
  }

  // ---- speaking -------------------------------------------------------------

  /** Streams one LLM token to Twilio for immediate TTS. Tokens are never trimmed. */
  streamToken(token: string): void {
    if (!this.isOpen || token.length === 0) return;
    this.transport.send({ type: "text", token, last: false });
    this.cycleTokens += 1;
  }

  /** Marks the end of a talk cycle so Twilio can flush TTS and listen. */
  endTalkCycle(): void {
    if (!this.isOpen || this.cycleTokens === 0) return;
    this.transport.send({ type: "text", token: "", last: true });
    this.cycleTokens = 0;
    this.lastAgentDoneAt = Date.now();
  }

  /** Speaks a fully scripted line (openings, handoffs) and records it as an assistant turn. */
  speakScripted(text: string, options: { interruptible?: boolean } = {}): void {
    if (!this.isOpen) return;
    this.transport.send({ type: "text", token: text, last: true, ...(options.interruptible === false ? { interruptible: false } : {}) });
    this.cycleTokens = 0;
    this.lastAgentDoneAt = Date.now() + estimateSpeechMs(text);
    this.messages.push({ role: "assistant", content: text });
    this.recordAgentText(text);
  }

  recordAgentText(text: string): void {
    const entry: TranscriptEntry = { at: new Date().toISOString(), role: "agent", speaker: this.speaker, text };
    this.transcript.push(entry);
    this.deps.bus.publish({ type: "transcript", callSid: this.callSid, role: "agent", speaker: this.speaker, text, at: entry.at });
  }

  // ---- voice ----------------------------------------------------------------

  setVoice(key: VoiceKey, speakerName?: string): void {
    this.currentVoice = key;
    this.speaker = speakerName ?? VOICES[key].label;
    if (!this.isOpen) return;
    this.transport.send({
      type: "language",
      ttsLanguage: "en-US",
      ttsProvider: "ElevenLabs",
      voice: voiceWithModel(key, this.deps.config.ELEVENLABS_MODEL),
    });
    this.deps.bus.publish({ type: "signal", callSid: this.callSid, note: `voice switched to ${this.speaker} (${VOICES[key].texture})`, at: new Date().toISOString() });
  }

  // ---- caller turns -----------------------------------------------------------

  /** Appends a caller utterance (with behavioural signals in scene mode) to history and the transcript. */
  addCallerTurn(text: string, options: { annotate?: boolean } = {}): void {
    const now = Date.now();
    const words = text.trim().split(/\s+/).filter(Boolean).length;
    const fillers = (text.match(/\b(um+|uh+|erm+|hmm+|you know|sort of|kind of|i guess|i mean)\b/gi) ?? []).length;
    const delayMs = this.lastAgentDoneAt ? Math.max(0, now - this.lastAgentDoneAt) : 0;

    this.signals.callerTurns += 1;
    this.signals.callerWords += words;
    this.signals.fillerWords += fillers;
    this.signals.totalResponseDelayMs += delayMs;

    let content = text;
    if (options.annotate ?? this.mode === "scene") {
      const parts: string[] = [];
      if (delayMs >= 2500) parts.push(`answered after ${(delayMs / 1000).toFixed(1)}s`);
      if (fillers > 0) parts.push(`${fillers} filler word${fillers === 1 ? "" : "s"}`);
      parts.push(`${words} word${words === 1 ? "" : "s"}`);
      if (this.interruptedLastTurn) parts.push(`interrupted you after ${(this.interruptedLastTurn.afterMs / 1000).toFixed(1)}s`);
      content = `${text}\n[signals: ${parts.join(", ")}]`;
    }
    this.interruptedLastTurn = null;

    this.messages.push({ role: "user", content });
    const entry: TranscriptEntry = { at: new Date(now).toISOString(), role: "caller", text };
    this.transcript.push(entry);
    this.deps.bus.publish({ type: "transcript", callSid: this.callSid, role: "caller", speaker: "caller", text, at: entry.at });
  }

  /** Injects an operator note as a user turn (silence, DTMF, time warnings). Not shown as caller speech. */
  addSystemNote(note: string): void {
    this.messages.push({ role: "user", content: `[${note}]` });
    this.transcript.push({ at: new Date().toISOString(), role: "system", text: note });
    this.deps.bus.publish({ type: "signal", callSid: this.callSid, note, at: new Date().toISOString() });
  }

  // ---- interruptions ------------------------------------------------------------

  /** Called when Twilio reports barge-in after a turn fully completed: trims history to what was actually heard. */
  truncateLastAssistantTurn(utteranceHeard: string): void {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const msg = this.messages[i]!;
      if (msg.role !== "assistant") continue;
      const heard = utteranceHeard.trim();
      if (typeof msg.content === "string") {
        msg.content = (heard || msg.content) + INTERRUPT_MARKER;
      } else {
        let replaced = false;
        msg.content = msg.content.map((block) => {
          if (block.type === "text" && !replaced) {
            replaced = true;
            return { ...block, text: (heard || block.text) + INTERRUPT_MARKER };
          }
          return block;
        });
        if (!replaced) msg.content = [...msg.content, { type: "text", text: (heard || "") + INTERRUPT_MARKER }];
      }
      return;
    }
  }

  /** Called by the engine when generation was aborted mid-stream. */
  commitPartialAssistant(streamedSoFar: string): void {
    const reported = (this.pendingInterruptUtterance ?? "").trim();
    const heard = reported || streamedSoFar.trim();
    this.pendingInterruptUtterance = null;
    this.cycleTokens = 0;
    if (!heard) return;
    this.messages.push({ role: "assistant", content: heard + INTERRUPT_MARKER });
    this.recordAgentText(heard + " …");
  }

  // ---- lifecycle -------------------------------------------------------------------

  startScene(scenario: Scenario, counterpart: Counterpart, pressure: number): void {
    this.scenario = scenario;
    this.counterpart = counterpart;
    this.pressure = pressure;
    this.mode = "scene";
    this.setVoice(counterpart.voice, counterpart.name);
    this.deps.store.updateSession(this.record.id, { scenario_id: scenario.id, scenario_title: scenario.title, pressure });
    this.deps.bus.publish({ type: "status", callSid: this.callSid, phase: "connected", mode: "scene", scenario: scenario.title, speaker: this.speaker, at: new Date().toISOString() });
  }

  persist(): void {
    this.deps.store.updateSession(this.record.id, {
      transcript: this.transcript,
      turns: this.signals.callerTurns,
      signals: { ...this.signals },
      pressure: this.pressure,
    });
  }

  /** Ends the relay session; Twilio then requests the <Connect action> URL and hangs up. */
  end(handoff?: Record<string, unknown>): void {
    if (this.ended) return;
    this.ended = true;
    if (this.transport.open) {
      this.transport.send({ type: "end", ...(handoff ? { handoffData: JSON.stringify(handoff) } : {}) });
    }
    this.deps.bus.publish({ type: "status", callSid: this.callSid, phase: "ended", mode: this.mode, at: new Date().toISOString() });
  }
}
