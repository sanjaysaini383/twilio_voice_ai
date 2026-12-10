import { logger } from "../logger.js";
import type { VoiceEngine, TurnHooks } from "../ai/engine.js";
import { formatScorecardMessage } from "../ai/scorecard.js";
import { getScenario, VOICES, clampPressure } from "../scenarios/library.js";
import { CallSession, estimateSpeechMs } from "./session.js";
import type { DtmfMessage, InterruptMessage, PromptMessage } from "./types.js";

/**
 * Drives one call: scripted openings, serialised LLM turns with barge-in, DTMF shortcuts,
 * silence recovery, time limits and the end-of-call scorecard.
 */
export class Conversation {
  private abort: AbortController | null = null;
  private turnChain: Promise<void> = Promise.resolve();
  private silenceTimer: NodeJS.Timeout | null = null;
  private maxCallTimer: NodeJS.Timeout | null = null;
  private wrapUpTimer: NodeJS.Timeout | null = null;
  private finalizing: Promise<void> | null = null;

  constructor(
    readonly session: CallSession,
    private readonly engine: VoiceEngine,
  ) {}

  // ---- openings ---------------------------------------------------------------

  /** Speaks the scripted opening for this call type. No LLM round-trip, so the first words land immediately. */
  start(): void {
    const { session } = this;
    const params = session.customParameters;
    const mode = params.mode ?? "inbound";
    const scenario = getScenario(params.scenario);
    const name = session.caller.name ? `${session.caller.name}, ` : "";

    this.armMaxCallTimers();

    if (scenario && (mode === "judge" || mode === "callback")) {
      const pressure = clampPressure(params.pressure, mode === "callback" ? Math.min(5, (session.history[0]?.scorecard?.next_pressure ?? 3)) : 2);
      const intro =
        mode === "callback"
          ? `Hey ${name}it's Jules from Pushback, calling you back for round two of ${scenario.title.toLowerCase()}. ` +
            (session.history[0]?.scorecard?.weak_spots?.[0]
              ? `Last time: ${session.history[0].scorecard.weak_spots[0]} Let's fix that. `
              : "") +
            `Press pound any time for a coaching timeout. Here's ${scenario.counterpart.name}.`
          : `Hi ${name}this is Jules from Pushback. You're about to rehearse ${scenario.title.toLowerCase()}. ` +
            `${scenario.counterpart.name}, ${scenario.counterpart.role}, is on the line. Press pound any time for a coaching timeout, star to make it harder. Here ${scenario.counterpart.name === "Mum" || scenario.counterpart.name === "Dana" || scenario.counterpart.name === "Priya" ? "she" : "he"} is.`;
      session.speakScripted(intro, { interruptible: false });
      session.startScene(scenario, scenario.counterpart, pressure);
      session.speakScripted(scenario.counterpart.opening);
      this.armSilenceTimer();
      return;
    }

    const back = session.caller.call_count > 1 ? `Welcome back${session.caller.name ? `, ${session.caller.name}` : ""}. ` : "";
    const last = session.history[0];
    const reminder = last?.scenario_title ? `Last time we did ${last.scenario_title.toLowerCase()}. Same again, or something new? ` : "";
    const opening =
      `${back}Hey, it's Jules from Pushback. ${reminder}` +
      (reminder ? "" : "Which conversation are you dreading? A raise, a landlord, an angry customer, an investor, your mum. Or describe your own.");
    session.speakScripted(opening);
    this.armSilenceTimer();
  }

  // ---- inbound events -------------------------------------------------------------

  handlePrompt(msg: PromptMessage): void {
    if (!msg.last) return; // partial prompts are disabled in TwiML; ignore defensively
    this.clearSilenceTimer();
    const text = msg.voicePrompt.trim();
    this.enqueueTurn(async () => {
      if (this.session.ended) return;
      this.session.addCallerTurn(text || "(inaudible)");
      if (this.session.wrapUpWarned && this.session.mode !== "ending") {
        this.session.addSystemNote("time: under one minute left on this call. Move to wrap-up and call end_session soon.");
        this.session.wrapUpWarned = false;
      }
      await this.runTurn();
    });
  }

  handleInterrupt(msg: InterruptMessage): void {
    const { session } = this;
    session.signals.interruptions += 1;
    session.interruptedLastTurn = { afterMs: msg.durationUntilInterruptMs };
    session.deps.bus.publish({ type: "signal", callSid: session.callSid, note: `caller interrupted after ${(msg.durationUntilInterruptMs / 1000).toFixed(1)}s`, at: new Date().toISOString() });
    if (this.abort) {
      // Generation still running: abort; the engine commits the partial text using this utterance.
      session.pendingInterruptUtterance = msg.utteranceUntilInterrupt;
      this.abort.abort();
    } else {
      session.truncateLastAssistantTurn(msg.utteranceUntilInterrupt);
    }
    this.clearSilenceTimer();
  }

  handleDtmf(msg: DtmfMessage): void {
    const digit = msg.digit;
    this.clearSilenceTimer();
    this.enqueueTurn(async () => {
      const { session } = this;
      if (session.ended) return;
      if (digit === "#") {
        session.addSystemNote(session.mode === "coach" ? "dtmf pound: caller wants to resume the scene; call resume_scene" : "dtmf pound: caller wants a coaching timeout; call coach_timeout now");
      } else if (digit === "*") {
        session.addSystemNote(
          session.scenario?.escalation && session.counterpart?.name !== session.scenario.escalation.name
            ? "dtmf star: caller wants it harder; say a handoff line and call escalate_counterpart"
            : "dtmf star: caller wants it harder; call set_pressure one level higher and continue",
        );
      } else if (digit === "0") {
        session.addSystemNote("dtmf zero: caller wants to finish; close the scene in one line and call end_session");
      } else if (/^[1-5]$/.test(digit)) {
        session.addSystemNote(`dtmf ${digit}: caller set the pressure level; call set_pressure with level ${digit}`);
      } else {
        return;
      }
      await this.runTurn();
    });
  }

  handleSocketClosed(): void {
    this.clearSilenceTimer();
    this.clearMaxCallTimers();
    this.abort?.abort();
    void this.finalize("socket-closed");
  }

  // ---- turn execution -----------------------------------------------------------------

  private enqueueTurn(work: () => Promise<void>): void {
    // A new caller turn supersedes whatever is being generated: abort, wait for it to settle, then run.
    this.abort?.abort();
    this.turnChain = this.turnChain.then(work).catch((err) => {
      logger.error({ callSid: this.session.callSid, error: err instanceof Error ? err.message : String(err) }, "turn failed");
    });
  }

  private async runTurn(): Promise<void> {
    const { session } = this;
    if (session.ended || !session.isOpen) return;
    const controller = new AbortController();
    this.abort = controller;
    let spokenWords = 0;

    const hooks: TurnHooks = {
      signal: controller.signal,
      onToken: (token) => {
        spokenWords += token.split(/\s+/).filter(Boolean).length;
        session.streamToken(token);
      },
      onTalkCycleEnd: () => session.endTalkCycle(),
      onToolCall: (name, input) => {
        logger.info({ callSid: session.callSid, tool: name, input }, "tool call");
      },
      onToolResult: (name, result) => {
        session.deps.bus.publish({ type: "tool", callSid: session.callSid, name, input: undefined, result, at: new Date().toISOString() });
        session.transcript.push({ at: new Date().toISOString(), role: "tool", text: `${name}: ${result.slice(0, 160)}` });
      },
    };

    const outcome = await this.engine.runTurn(session, hooks);
    if (this.abort === controller) this.abort = null;
    session.persist();

    if (outcome === "error" && !controller.signal.aborted && session.isOpen) {
      session.speakScripted("Sorry, I lost you for a second. Say that again?");
    }
    if (session.endRequested && !session.ended) {
      const waitMs = Math.min(10_000, estimateSpeechMs("x ".repeat(Math.max(spokenWords, 6))));
      setTimeout(() => {
        session.end({ reason: "session-complete" });
        void this.finalize("end-session");
      }, waitMs);
      return;
    }
    if (outcome !== "aborted") this.armSilenceTimer(spokenWords);
  }

  // ---- silence and time limits ----------------------------------------------------------

  private armSilenceTimer(lastSpokenWords = 0): void {
    this.clearSilenceTimer();
    const { session } = this;
    if (session.ended) return;
    const speechMs = estimateSpeechMs("x ".repeat(lastSpokenWords));
    const delay = session.deps.config.SILENCE_NUDGE_SECONDS * 1000 + speechMs;
    this.silenceTimer = setTimeout(() => {
      if (session.ended) return;
      session.signals.nudges += 1;
      this.enqueueTurn(async () => {
        if (session.signals.nudges >= 3) {
          session.end({ reason: "silence" });
          await this.finalize("silence");
          return;
        }
        session.addSystemNote(
          session.signals.nudges === 1
            ? `silence: the caller has said nothing for ${session.deps.config.SILENCE_NUDGE_SECONDS} seconds; nudge once, in character`
            : "silence again: offer to wrap up in one line, then if appropriate call end_session",
        );
        await this.runTurn();
      });
    }, delay);
  }

  private clearSilenceTimer(): void {
    if (this.silenceTimer) clearTimeout(this.silenceTimer);
    this.silenceTimer = null;
  }

  private armMaxCallTimers(): void {
    const maxMs = this.session.deps.config.MAX_CALL_MINUTES * 60_000;
    this.wrapUpTimer = setTimeout(() => {
      this.session.wrapUpWarned = true;
    }, Math.max(0, maxMs - 60_000));
    this.maxCallTimer = setTimeout(() => {
      if (this.session.ended) return;
      this.session.speakScripted("That's time for today. Your scorecard's on its way. Call back any time.");
      setTimeout(() => {
        this.session.end({ reason: "max-duration" });
        void this.finalize("max-duration");
      }, 5000);
    }, maxMs);
  }

  private clearMaxCallTimers(): void {
    if (this.maxCallTimer) clearTimeout(this.maxCallTimer);
    if (this.wrapUpTimer) clearTimeout(this.wrapUpTimer);
    this.maxCallTimer = null;
    this.wrapUpTimer = null;
  }

  // ---- end of call -----------------------------------------------------------------------

  /** Persists the session and, if a scene ran, scores it and sends the scorecard. Runs once per call. */
  finalize(reason: string): Promise<void> {
    if (this.finalizing) return this.finalizing;
    this.finalizing = this.doFinalize(reason);
    return this.finalizing;
  }

  private async doFinalize(reason: string): Promise<void> {
    const { session } = this;
    const { store, gateway, bus, config } = session.deps;
    this.clearSilenceTimer();
    this.clearMaxCallTimers();
    session.finalized = true;
    session.persist();
    store.updateSession(session.record.id, { ended_at: new Date().toISOString() });
    logger.info({ callSid: session.callSid, reason, turns: session.signals.callerTurns, elapsedMs: session.elapsedMs }, "call finalized");

    const sceneTurns = session.transcript.filter((t) => t.role === "caller").length;
    if (!session.scenario || sceneTurns < 2) return;

    try {
      const card = await this.engine.scorecard(session);
      store.updateSession(session.record.id, { scorecard: card });
      const body = formatScorecardMessage(session, card, config.TWILIO_PHONE_NUMBER ?? "");
      const sent = await gateway.sendFollowup(session.phone, body);
      bus.publish({ type: "scorecard", callSid: session.callSid, scorecard: card, delivered: sent.ok, channel: config.FOLLOWUP_CHANNEL, at: new Date().toISOString() });
    } catch (err) {
      logger.error({ callSid: session.callSid, error: err instanceof Error ? err.message : String(err) }, "scorecard failed");
    }
  }
}

export const HOST_NAME = VOICES.host.label;
