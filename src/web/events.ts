import { EventEmitter } from "node:events";
import type { Scorecard } from "../state/db.js";

export type LiveEvent =
  | { type: "status"; callSid: string; phase: "connected" | "reconnected" | "ended"; mode: string; scenario?: string; speaker?: string; at: string }
  | { type: "transcript"; callSid: string; role: "caller" | "agent"; speaker: string; text: string; at: string }
  | { type: "tool"; callSid: string; name: string; input: unknown; result: string; at: string }
  | { type: "signal"; callSid: string; note: string; at: string }
  | { type: "scorecard"; callSid: string; scorecard: Scorecard; delivered: boolean; channel: string; at: string };

/**
 * In-process fan-out of call events to the dashboard's SSE stream.
 * Keeps a short ring buffer so a page opened mid-call can catch up.
 */
export class EventBus {
  private readonly emitter = new EventEmitter();
  private readonly buffer: LiveEvent[] = [];
  private static readonly MAX_BUFFER = 300;

  publish(event: LiveEvent): void {
    this.buffer.push(event);
    if (this.buffer.length > EventBus.MAX_BUFFER) this.buffer.shift();
    this.emitter.emit("event", event);
  }

  subscribe(listener: (event: LiveEvent) => void): () => void {
    this.emitter.on("event", listener);
    return () => this.emitter.off("event", listener);
  }

  recent(callSid?: string): LiveEvent[] {
    return callSid ? this.buffer.filter((e) => e.callSid === callSid) : this.buffer.slice(-80);
  }
}
