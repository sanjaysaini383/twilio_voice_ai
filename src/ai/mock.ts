import type { CallSession } from "../relay/session.js";
import type { Scorecard } from "../state/db.js";
import { SCENARIOS, VOICES } from "../scenarios/library.js";
import type { TurnHooks, TurnOutcome, VoiceEngine } from "./engine.js";
import { heuristicScorecard } from "./scorecard.js";
import { executeTool } from "./tools.js";

const KEYWORDS: Array<[RegExp, string]> = [
  [/\b(raise|salary|pay|compensation|promotion|manager|boss)\b/i, "raise"],
  [/\b(rent|landlord|lease|flat|apartment)\b/i, "landlord"],
  [/\b(customer|support|refund|complain|angry)\b/i, "customer"],
  [/\b(investor|pitch|startup|funding|vc)\b/i, "pitch"],
  [/\b(roommate|flatmate|housemate|move out)\b/i, "roommate"],
  [/\b(mum|mom|mother|parent|abroad|moving)\b/i, "parent"],
];

const PUSHBACK_LINES = [
  "That's not how I see it. What makes you think now is the moment?",
  "Everyone says that. Give me something specific.",
  "I hear you. I'm still not convinced. What happens if I say no?",
  "Let's be honest, you're asking me to make an exception. Why you?",
  "Short version. What exactly do you want from me today?",
];

/** Most recent caller utterance or operator note: what the engine should react to. */
function lastCallerText(session: CallSession): string {
  for (let i = session.transcript.length - 1; i >= 0; i--) {
    const t = session.transcript[i]!;
    if (t.role === "caller" || t.role === "system") return t.text;
  }
  return "";
}

/** Most recent thing the caller actually said, for quoting back. */
function lastCallerSpeech(session: CallSession): string {
  for (let i = session.transcript.length - 1; i >= 0; i--) {
    const t = session.transcript[i]!;
    if (t.role === "caller") return t.text;
  }
  return "";
}

/**
 * A scripted stand-in for Claude so the whole pipeline (streaming, barge-in, tools, SQLite, SMS, SSE)
 * can be exercised without an API key. Deliberately simple; it is not the product.
 */
export class MockVoiceEngine implements VoiceEngine {
  readonly label = "mock";
  private objection = 0;

  private async speak(session: CallSession, hooks: TurnHooks, text: string): Promise<boolean> {
    const words = text.split(" ");
    let spoken = "";
    for (let i = 0; i < words.length; i++) {
      if (hooks.signal.aborted) {
        session.commitPartialAssistant(spoken);
        return false;
      }
      const token = (i === 0 ? "" : " ") + words[i];
      spoken += token;
      hooks.onToken(token);
      await new Promise((r) => setTimeout(r, 25));
    }
    session.messages.push({ role: "assistant", content: text });
    session.recordAgentText(text);
    hooks.onTalkCycleEnd();
    return true;
  }

  private async tool(session: CallSession, hooks: TurnHooks, name: string, input: unknown): Promise<string> {
    hooks.onToolCall(name, input);
    const result = await executeTool(name, input, { session });
    hooks.onToolResult(name, result);
    session.messages.push({ role: "user", content: `[tool ${name}: ${result}]` });
    return result;
  }

  async runTurn(session: CallSession, hooks: TurnHooks): Promise<TurnOutcome> {
    const text = lastCallerText(session);
    const say = (line: string) => this.speak(session, hooks, line).then((ok) => (ok ? "done" : "aborted") as TurnOutcome);

    if (session.mode === "ending") return say("Thanks for calling. Go get it.");

    if (/second silence|silence again/i.test(text)) {
      await this.tool(session, hooks, "end_session", {});
      return say("Sounds like you've gone. Call back whenever you're ready.");
    }
    if (/silence/i.test(text)) {
      return say(session.mode === "scene" ? "Still there? Take your time." : "Still with me? Which conversation are we rehearsing?");
    }
    if (/\bmy name is (\w+)/i.test(text)) {
      const name = text.match(/\bmy name is (\w+)/i)![1]!;
      await this.tool(session, hooks, "remember_name", { name });
    }

    if (session.mode === "host") {
      const hit = KEYWORDS.find(([re]) => re.test(text));
      if (hit) {
        const scenario = SCENARIOS.find((s) => s.id === hit[1])!;
        await this.tool(session, hooks, "start_scene", { scenario_id: scenario.id, pressure: 2 });
        return say(scenario.counterpart.opening);
      }
      return say(`Got it. Which one is it: a raise, a landlord, an angry customer, an investor, or something else?`);
    }

    if (session.mode === "coach") {
      if (/\b(ready|yes|go back|resume|let's go|okay)\b/i.test(text)) {
        await this.tool(session, hooks, "resume_scene", {});
        return say("So. Where were we. You were about to give me a number.");
      }
      return say("Try leading with the number and one reason. Ready to go back in?");
    }

    // scene mode
    if (/dtmf pound|\b(stop|pause|time ?out|help|how am i doing)\b/i.test(text)) {
      await this.tool(session, hooks, "coach_timeout", {});
      const quote = lastCallerSpeech(session).split(" ").slice(0, 6).join(" ");
      return say(`${VOICES.coach.label} here. You said "${quote}" and then trailed off. Lead with the number next time. Ready to go back in?`);
    }
    if (/dtmf star|\b(escalat|tougher|harder|boss|cfo)\b/i.test(text)) {
      const result = await this.tool(session, hooks, "escalate_counterpart", {});
      if (result.startsWith("You are now")) return say(session.counterpart?.opening ?? "Go on.");
      return say("Harder it is. Convince me.");
    }
    if (/\b(call me back|ring me|callback)\b/i.test(text)) {
      const minutes = Number(text.match(/(\d+)\s*minute/i)?.[1] ?? 2);
      await this.tool(session, hooks, "schedule_callback", { minutes_from_now: minutes, note: "round two" });
      return say(`Fine. I'll call you back in ${minutes} minutes and we'll go again.`);
    }
    if (/\btext me\b/i.test(text)) {
      await this.tool(session, hooks, "send_text_note", { message: "Lead with the number, then the reason, then the date you want an answer." });
      return say("Sent. Now, where were we?");
    }
    if (/\b(done|that's it|finish|wrap up|goodbye|bye)\b/i.test(text)) {
      await this.tool(session, hooks, "end_session", {});
      return say("Alright. Thanks for the push. Your scorecard's on its way. Bye for now.");
    }
    const line = PUSHBACK_LINES[this.objection % PUSHBACK_LINES.length]!;
    this.objection += 1;
    return say(line);
  }

  async scorecard(session: CallSession): Promise<Scorecard> {
    return heuristicScorecard(session);
  }
}
