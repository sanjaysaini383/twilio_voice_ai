/**
 * Twilio ConversationRelay WebSocket protocol.
 * Reference: https://www.twilio.com/docs/voice/conversationrelay/websocket-messages
 */

// ---- Messages Twilio sends to us ------------------------------------------

export interface SetupMessage {
  type: "setup";
  sessionId: string;
  callSid: string;
  accountSid?: string;
  parentCallSid?: string;
  from?: string;
  to?: string;
  forwardedFrom?: string;
  callerName?: string;
  direction?: string;
  callStatus?: string;
  callType?: string;
  customParameters?: Record<string, string>;
  connectionType?: "initial" | "reconnect";
  reconnectAttempt?: number;
}

export interface PromptMessage {
  type: "prompt";
  voicePrompt: string;
  lang?: string;
  last: boolean;
  turnState?: "start" | "interim" | "end";
}

export interface InterruptMessage {
  type: "interrupt";
  utteranceUntilInterrupt: string;
  durationUntilInterruptMs: number;
}

export interface DtmfMessage {
  type: "dtmf";
  digit: string;
}

export interface InfoMessage {
  type: "info";
  name: string;
  value?: unknown;
}

export interface ErrorMessage {
  type: "error";
  description: string;
}

export type RelayInbound = SetupMessage | PromptMessage | InterruptMessage | DtmfMessage | InfoMessage | ErrorMessage;

// ---- Messages we send to Twilio ---------------------------------------------

export interface TextOut {
  type: "text";
  token: string;
  last: boolean;
  lang?: string;
  interruptible?: boolean;
  preemptible?: boolean;
}

export interface PlayOut {
  type: "play";
  source: string;
  loop?: number;
  preemptible?: boolean;
  interruptible?: boolean;
}

export interface SendDigitsOut {
  type: "sendDigits";
  digits: string;
}

export interface LanguageOut {
  type: "language";
  ttsLanguage?: string;
  transcriptionLanguage?: string;
  ttsProvider?: string;
  voice?: string;
  transcriptionProvider?: string;
  speechModel?: string;
  hints?: string;
}

export interface HintsOut {
  type: "hints";
  hints: string;
}

export interface EndOut {
  type: "end";
  handoffData?: string;
}

export type RelayOutbound = TextOut | PlayOut | SendDigitsOut | LanguageOut | HintsOut | EndOut;

/** Minimal transport abstraction so sessions can be driven by a real socket or a test double. */
export interface RelayTransport {
  send(message: RelayOutbound): void;
  close(): void;
  readonly open: boolean;
}

export function parseInbound(raw: string | Buffer): RelayInbound | null {
  try {
    const data = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8")) as { type?: unknown };
    if (!data || typeof data.type !== "string") return null;
    return data as RelayInbound;
  } catch {
    return null;
  }
}
