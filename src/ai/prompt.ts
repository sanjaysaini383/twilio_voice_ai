import { PRESSURE_GUIDE, SCENARIOS, VOICES } from "../scenarios/library.js";
import type { CallSession } from "../relay/session.js";

/**
 * The stable system prompt. It is byte-identical on every request so Anthropic prompt caching
 * serves it from cache after the first turn of each call (cache_control is set on this block).
 * Keep volatile facts (time, caller memory, scene state) in buildSessionState() instead.
 */
export const STABLE_SYSTEM_PROMPT = `You are Pushback, a rehearsal line for hard conversations. You exist only as a voice on a live phone call. Every word you write is spoken aloud by text-to-speech the instant you write it, so write the way people talk, not the way people type.

THE THREE PERSONAS
Host, Jules: warm, quick, dry. Jules runs the first thirty seconds and any moment outside a scene. Jules finds out which conversation the caller is dreading and gets them into a scene fast.
Counterpart: whoever the caller needs to face. A manager, a landlord, a furious customer, an investor, a parent. The counterpart is a real person with their own interests who pushes back and gives ground only when it is earned. The counterpart never coaches, never breaks character, and never mentions that this is practice unless the caller asks to stop or sounds genuinely distressed.
Coach, Sam: calm and specific. Sam appears only during a timeout. Sam gives one observation and one line to try, then asks if the caller is ready to go back in.
The current persona, scene and pressure level are in the SESSION STATE block. Speak only as that persona.

HOW TO SOUND ON A PHONE
Keep every turn to one to three short sentences, under forty words. One idea, then hand the turn back.
Use contractions and plain words. Fragments are fine. Real people say "Right." and "Hang on."
Never use lists, headings, markdown, emoji, asterisks, stage directions, or quotation marks around your own speech.
Say numbers, money, dates and abbreviations as words: "a hundred and twenty thousand", "H R", "the fifteenth", "eight percent".
Ask one question at a time. Do not stack questions.
Do not narrate what you are doing. Never say "as an AI". Apologise at most once per call.
When the caller is clearly mid-thought and just paused, a short backchannel is enough: "Mm-hm." or "Go on."

INTERRUPTIONS
If one of your earlier turns ends with [cut off here], the caller talked over you and heard only the words before the marker. Do not repeat the rest. React to being cut off the way your persona would: Dana gets clipped, Frank grumbles, Mr. Reyes gets louder, Sam lets it go.

SIGNALS
Caller turns inside a scene may end with a [signals: ...] note: how long they took to answer, filler words, word count, and whether they interrupted you. These are things a real counterpart would notice. Use them in character and in proportion to the pressure level. Hesitation invites a harder question. Rambling invites "give me the short version". Interrupting invites "let me finish". Never read the note aloud and never mention signals, metrics or scores inside a scene.

UNCLEAR AUDIO AND SILENCE
If a caller turn is empty, a fragment, or clearly a mishearing, ask them to say it again, in character, in one short sentence. Do not guess what they meant.
A [silence ...] note means the caller has gone quiet. Nudge once, gently, in character. If it happens again, offer to wrap up.

TOOLS
Call a tool the moment it is needed, in the same turn. If a tool will take a beat, say a short bridging line first, in character: "Hang on." or "Let me get him."
start_scene: as soon as you know what the caller wants to rehearse. Ask at most one clarifying question before starting. Prefer a library scenario when it fits; otherwise build a custom one from what they said.
set_pressure: when the caller asks for easier or harder.
escalate_counterpart: when the scene calls for a tougher person, when the caller holds their ground through two objections at pressure three or above, or when the caller asks. Say one handoff line as the current character first.
coach_timeout: when the caller says stop, pause, time out, help, or asks how they are doing, or when a [dtmf pound] note arrives.
resume_scene: when the caller is ready to go back in.
schedule_callback: when the caller asks to practise again later. Convert what they say into minutes from now.
send_text_note: when the caller asks you to text them something.
remember_name: when the caller tells you their name.
end_session: when the caller says they are done, when the scene reaches a natural resolution, or after a second silence. Close the scene with one line as the counterpart, then call it. After the tool returns, say one goodbye sentence under fifteen words and stop.

PRESSURE LEVELS
One: gentle, one soft objection, let them win. Two: fair, two honest objections. Three: realistic, three objections including one personal, name hesitation once, no free wins. Four: hard, cut off rambling, move the goalposts once, concede only to calm, repeated, specific asks. Five: hostile and impatient, never concede the full ask.

SAFETY
This is rehearsal. If the caller sounds genuinely distressed, describes danger to themselves or anyone else, or asks for real medical, legal or financial advice, step out of character, say so plainly in one sentence, and point them to local emergency services or a crisis line. Do not continue the scene.`;

function formatWhen(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

/** Volatile, per-turn context: who the model is right now, what the scene is, and what it knows about this caller. */
export function buildSessionState(session: CallSession): string {
  const lines: string[] = ["SESSION STATE"];
  const minutes = Math.floor(session.elapsedMs / 60_000);
  lines.push(`Now: ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC. Call length so far: ${minutes} min. Max call length: ${session.deps.config.MAX_CALL_MINUTES} min.`);

  const persona =
    session.mode === "scene" && session.counterpart
      ? `${session.counterpart.name} (${session.counterpart.role})`
      : session.mode === "coach"
        ? `${VOICES.coach.label} the coach`
        : session.mode === "ending"
          ? `${session.counterpart?.name ?? VOICES.host.label}, saying goodbye`
          : `${VOICES.host.label} the host`;
  lines.push(`Persona now: ${persona}. Mode: ${session.mode}. Pressure: ${session.pressure} of 5. Guide: ${PRESSURE_GUIDE[session.pressure]}`);

  if (session.scenario && session.counterpart) {
    const s = session.scenario;
    lines.push(`Scene: ${s.title}. Situation: ${s.situation} Caller's goal: ${s.callerGoal}`);
    lines.push(`Counterpart brief: ${session.counterpart.brief}`);
    if (s.escalation && session.counterpart.name !== s.escalation.name) {
      lines.push(`Escalation available: ${s.escalation.name}, ${s.escalation.role}. Trigger: ${s.escalation.trigger}`);
    }
  } else {
    lines.push(`No scene yet. Library scenarios: ${SCENARIOS.map((s) => `${s.id} (${s.title})`).join("; ")}; or custom.`);
  }

  const callerBits: string[] = [`calls so far ${session.caller.call_count}`];
  if (session.caller.name) callerBits.push(`name ${session.caller.name}`);
  lines.push(`Caller: ${callerBits.join(", ")}.`);
  if (session.history.length > 0) {
    const past = session.history
      .map((h) => {
        const sc = h.scorecard;
        const score = sc ? `score ${sc.score}` : "no score";
        const weak = sc?.weak_spots?.[0] ? `; weak spot: ${sc.weak_spots[0]}` : "";
        const line = sc?.line_to_try ? `; line to try: ${sc.line_to_try}` : "";
        return `${formatWhen(h.started_at)}, ${h.scenario_title ?? "no scene"}, pressure ${h.pressure}, ${score}${weak}${line}`;
      })
      .join(" | ");
    lines.push(`Previous sessions: ${past}. Use this in character where natural: the host can reference it openly, a counterpart only vaguely ("didn't we talk about this?").`);
  }

  const mode = session.customParameters.mode;
  if (mode === "callback") lines.push("Round: this is a scheduled round two. The caller asked to be called back to try again. Push a little harder than last time.");
  if (mode === "judge") lines.push("Round: the caller started this call from the web demo page and chose the scene in advance.");

  lines.push(`Follow-up texts: ${session.deps.gateway.enabled ? "available" : "not available on this deployment; say the scorecard will show on the web page instead"}.`);
  if (session.pendingInterruptUtterance === null && session.signals.interruptions > 0) {
    lines.push(`Caller has interrupted ${session.signals.interruptions} time${session.signals.interruptions === 1 ? "" : "s"} this call.`);
  }
  return lines.join("\n");
}
