import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { logger } from "../logger.js";
import type { CallSession } from "../relay/session.js";
import {
  CUSTOM_SCENARIO_ID,
  PRESSURE_GUIDE,
  SCENARIOS,
  VOICES,
  buildCustomScenario,
  clampPressure,
  getScenario,
} from "../scenarios/library.js";

const scenarioIds = [...SCENARIOS.map((s) => s.id), CUSTOM_SCENARIO_ID];

/**
 * Tool surface exposed to Claude. Every tool executes real side effects mid-call:
 * voice switches over the ConversationRelay socket, SQLite writes, Twilio SMS/WhatsApp, scheduled outbound calls.
 */
export const TOOL_DEFINITIONS: Anthropic.Tool[] = [
  {
    name: "start_scene",
    description:
      "Start the rehearsal scene. Switches the voice to the counterpart and puts you in character. Use a library scenario_id when one fits; otherwise pass scenario_id 'custom' with the custom block built from what the caller said.",
    eager_input_streaming: true,
    input_schema: {
      type: "object",
      properties: {
        scenario_id: { type: "string", enum: scenarioIds, description: "Library scenario or 'custom'." },
        pressure: { type: "integer", minimum: 1, maximum: 5, description: "Difficulty 1 (gentle) to 5 (hostile). Default 2; use 3 for callers who say they want it realistic." },
        custom: {
          type: "object",
          description: "Required when scenario_id is 'custom'.",
          properties: {
            counterpart_name: { type: "string", description: "First name of the person the caller is rehearsing with." },
            counterpart_role: { type: "string", description: "Their relationship to the caller, e.g. 'the caller's co-founder'." },
            situation: { type: "string", description: "Two or three sentences of context, written so the counterpart has real interests and objections." },
            caller_goal: { type: "string", description: "What the caller wants out of the conversation." },
          },
          required: ["counterpart_name", "counterpart_role", "situation", "caller_goal"],
        },
      },
      required: ["scenario_id"],
    },
  },
  {
    name: "set_pressure",
    description: "Change the difficulty of the scene from 1 (gentle) to 5 (hostile).",
    eager_input_streaming: true,
    input_schema: {
      type: "object",
      properties: { level: { type: "integer", minimum: 1, maximum: 5 } },
      required: ["level"],
    },
  },
  {
    name: "escalate_counterpart",
    description:
      "Hand the conversation to the tougher counterpart defined for this scene (for example the CFO replacing the manager). The voice changes. Say one short handoff line as the current character before calling this.",
    eager_input_streaming: true,
    input_schema: {
      type: "object",
      properties: { reason: { type: "string", description: "Why the scene is escalating, in a few words." } },
      required: [],
    },
  },
  {
    name: "coach_timeout",
    description: "Pause the scene and switch to Sam the coach. Returns the recent exchange and the caller's signals so you can give one specific observation and one line to try.",
    eager_input_streaming: true,
    input_schema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "resume_scene",
    description: "Leave coaching and go back into the scene as the counterpart, picking up exactly where it left off.",
    eager_input_streaming: true,
    input_schema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "schedule_callback",
    description: "Schedule Pushback to call the caller back for another round. Convert what the caller says into minutes from now.",
    eager_input_streaming: true,
    input_schema: {
      type: "object",
      properties: {
        minutes_from_now: { type: "integer", minimum: 1, maximum: 10080, description: "How many minutes from now to place the call." },
        note: { type: "string", description: "What to practise next time, in a few words." },
      },
      required: ["minutes_from_now"],
    },
  },
  {
    name: "send_text_note",
    description: "Send the caller a text message right now (SMS or WhatsApp depending on deployment). Keep it under three hundred characters.",
    eager_input_streaming: true,
    input_schema: {
      type: "object",
      properties: { message: { type: "string", maxLength: 300 } },
      required: ["message"],
    },
  },
  {
    name: "remember_name",
    description: "Save the caller's first name so future calls can greet them by name.",
    eager_input_streaming: true,
    input_schema: {
      type: "object",
      properties: { name: { type: "string", maxLength: 40 } },
      required: ["name"],
    },
  },
  {
    name: "end_session",
    description: "Finish the call. Generates the caller's scorecard and sends it as a text where available, then hangs up after your goodbye line.",
    eager_input_streaming: true,
    input_schema: {
      type: "object",
      properties: { reason: { type: "string", description: "Why the session is ending, in a few words." } },
      required: [],
    },
  },
];

const StartSceneInput = z.object({
  scenario_id: z.string(),
  pressure: z.number().int().min(1).max(5).optional(),
  custom: z
    .object({
      counterpart_name: z.string().min(1),
      counterpart_role: z.string().min(1),
      situation: z.string().min(1),
      caller_goal: z.string().min(1),
    })
    .optional(),
});
const SetPressureInput = z.object({ level: z.number().int().min(1).max(5) });
const EscalateInput = z.object({ reason: z.string().optional() });
const EmptyInput = z.object({}).passthrough();
const ScheduleInput = z.object({ minutes_from_now: z.number().int().min(1).max(10080), note: z.string().optional() });
const TextNoteInput = z.object({ message: z.string().min(1).max(320) });
const RememberNameInput = z.object({ name: z.string().min(1).max(40) });
const EndInput = z.object({ reason: z.string().optional() });

export interface ToolContext {
  session: CallSession;
}

function minutesToWords(minutes: number): string {
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  const hours = `${h} hour${h === 1 ? "" : "s"}`;
  return m ? `${hours} and ${m} minutes` : hours;
}

function recentExchange(session: CallSession, turns = 6): string {
  return session.transcript
    .filter((t) => t.role === "caller" || t.role === "agent")
    .slice(-turns)
    .map((t) => `${t.role === "caller" ? "Caller" : t.speaker ?? "Agent"}: ${t.text}`)
    .join("\n");
}

/**
 * Executes a tool call. Inputs arrive from eager input streaming, so each is validated with zod before use
 * (a tolerant parser can hand back a truncated object that still looks plausible).
 */
export async function executeTool(name: string, rawInput: unknown, ctx: ToolContext): Promise<string> {
  const { session } = ctx;
  const { store, gateway } = session.deps;

  switch (name) {
    case "start_scene": {
      const parsed = StartSceneInput.safeParse(rawInput);
      if (!parsed.success) return `INVALID_INPUT: ${parsed.error.issues.map((i) => i.message).join("; ")}`;
      const { scenario_id, custom } = parsed.data;
      const pressure = clampPressure(parsed.data.pressure, 2);
      let scenario = getScenario(scenario_id);
      if (!scenario) {
        if (!custom) return "INVALID_INPUT: a custom scene needs the custom block (counterpart_name, counterpart_role, situation, caller_goal).";
        scenario = buildCustomScenario({
          counterpartName: custom.counterpart_name,
          counterpartRole: custom.counterpart_role,
          situation: custom.situation,
          callerGoal: custom.caller_goal,
        });
      }
      session.startScene(scenario, scenario.counterpart, pressure);
      const opening = scenario.counterpart.opening
        ? `Open with exactly this line, then stop and wait: ${scenario.counterpart.opening}`
        : "Open the scene with one natural first line in character, then stop and wait.";
      return `Scene started. You are now ${scenario.counterpart.name}, ${scenario.counterpart.role}. Voice switched. Pressure ${pressure}: ${PRESSURE_GUIDE[pressure]} ${opening}`;
    }

    case "set_pressure": {
      const parsed = SetPressureInput.safeParse(rawInput);
      if (!parsed.success) return "INVALID_INPUT: level must be an integer from 1 to 5.";
      session.pressure = parsed.data.level;
      store.updateSession(session.record.id, { pressure: session.pressure });
      return `Pressure is now ${session.pressure}: ${PRESSURE_GUIDE[session.pressure]} Acknowledge in one short line in character and continue.`;
    }

    case "escalate_counterpart": {
      EscalateInput.safeParse(rawInput);
      const esc = session.scenario?.escalation;
      if (!session.scenario || !esc) {
        return "No escalation is defined for this scene. Raise the pressure with set_pressure instead and keep going as the same character.";
      }
      if (session.counterpart?.name === esc.name) return `You are already ${esc.name}. Keep going.`;
      session.counterpart = esc;
      session.mode = "scene";
      session.setVoice(esc.voice, esc.name);
      return `You are now ${esc.name}, ${esc.role}. Voice switched. Brief: ${esc.brief} Open with exactly this line, then stop and wait: ${esc.opening}`;
    }

    case "coach_timeout": {
      EmptyInput.safeParse(rawInput);
      if (!session.scenario) return "There is no scene running yet. Stay as Jules and help the caller pick one.";
      session.mode = "coach";
      session.setVoice("coach", VOICES.coach.label);
      const s = session.signals;
      const avgDelay = s.callerTurns ? (s.totalResponseDelayMs / s.callerTurns / 1000).toFixed(1) : "0";
      return [
        `Timeout. You are now Sam the coach. Voice switched. The scene is paused, not over.`,
        `Recent exchange:\n${recentExchange(session)}`,
        `Signals this call: ${s.callerTurns} caller turns, ${s.fillerWords} filler words, ${s.interruptions} interruptions by the caller, average response delay ${avgDelay} seconds.`,
        `Give one specific observation quoting something they actually said, then one concrete line they could try instead. Under forty words total. Then ask if they are ready to go back in. Do not lecture.`,
      ].join("\n");
    }

    case "resume_scene": {
      EmptyInput.safeParse(rawInput);
      if (!session.scenario || !session.counterpart) return "There is no scene to resume. Start one with start_scene.";
      session.mode = "scene";
      session.setVoice(session.counterpart.voice, session.counterpart.name);
      return `Back in the scene. You are ${session.counterpart.name} again. Voice switched. Pick up exactly where the conversation left off with one line, as if the timeout never happened.`;
    }

    case "schedule_callback": {
      const parsed = ScheduleInput.safeParse(rawInput);
      if (!parsed.success) return "INVALID_INPUT: minutes_from_now must be an integer between 1 and 10080.";
      const dueAt = new Date(Date.now() + parsed.data.minutes_from_now * 60_000);
      const row = store.scheduleCallback({
        phone: session.phone,
        scenarioId: session.scenario?.id ?? null,
        note: parsed.data.note ?? null,
        dueAt,
      });
      logger.info({ callbackId: row.id, dueAt: row.due_at }, "callback scheduled");
      if (!gateway.enabled) {
        return `Callback noted for ${minutesToWords(parsed.data.minutes_from_now)} from now, but this deployment has no Twilio credentials so the call cannot actually be placed. Tell the caller honestly in one line.`;
      }
      return `Callback scheduled: Pushback will ring this number in ${minutesToWords(parsed.data.minutes_from_now)} for round two${session.scenario ? ` of ${session.scenario.title}` : ""}. Confirm to the caller in one short sentence, in character as Jules if outside a scene.`;
    }

    case "send_text_note": {
      const parsed = TextNoteInput.safeParse(rawInput);
      if (!parsed.success) return "INVALID_INPUT: message is required and must be under 320 characters.";
      const result = await gateway.sendFollowup(session.phone, `Pushback: ${parsed.data.message}`);
      if (result.ok) return "Text sent. Confirm in a few words and continue.";
      return `Text could not be sent (${result.error ?? "unknown error"}). Tell the caller briefly that the text didn't go through and continue.`;
    }

    case "remember_name": {
      const parsed = RememberNameInput.safeParse(rawInput);
      if (!parsed.success) return "INVALID_INPUT: name is required.";
      const name = parsed.data.name.trim().split(/\s+/)[0]!;
      store.setCallerName(session.phone, name);
      session.caller = { ...session.caller, name };
      return `Remembered: ${name}. Continue naturally.`;
    }

    case "end_session": {
      EndInput.safeParse(rawInput);
      session.endRequested = true;
      session.mode = "ending";
      const scorecardNote = session.scenario
        ? gateway.enabled
          ? " A scorecard text is on its way to their phone; mention it."
          : " Their scorecard will appear on the web page; mention it."
        : "";
      return `Session closing.${scorecardNote} Say one warm goodbye sentence under fifteen words, then stop. The line hangs up after you finish.`;
    }

    default:
      return `Unknown tool ${name}.`;
  }
}
