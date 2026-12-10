import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import { logger } from "../logger.js";
import type { CallSession } from "../relay/session.js";
import type { Scorecard } from "../state/db.js";

export const ScorecardSchema = z.object({
  score: z.number().int().min(0).max(100).describe("Overall performance from 0 to 100."),
  headline: z.string().describe("One sentence verdict, under fifteen words, spoken-friendly."),
  strengths: z.array(z.string()).min(1).max(2).describe("One or two things the caller did well, each quoting their words where possible."),
  weak_spots: z.array(z.string()).min(1).max(2).describe("One or two specific habits that cost them, each under twenty words."),
  best_line: z.string().describe("The strongest thing the caller actually said, verbatim or near-verbatim."),
  line_to_try: z.string().describe("One concrete sentence they could say next time."),
  next_pressure: z.number().int().min(1).max(5).describe("Recommended pressure level for the next round."),
});

function transcriptText(session: CallSession): string {
  return session.transcript
    .filter((t) => t.role === "caller" || t.role === "agent")
    .map((t) => `${t.role === "caller" ? "CALLER" : (t.speaker ?? "AGENT").toUpperCase()}: ${t.text}`)
    .join("\n");
}

export const SCORECARD_SYSTEM =
  "You are a blunt, kind communication coach reviewing a transcript of a rehearsed difficult conversation. " +
  "Score the CALLER only. Reward specific asks, calm under pushback, holding a boundary, and naming the other person's interest. " +
  "Penalise apologising, vagueness, caving at the first objection, rambling, and promising things they cannot deliver. " +
  "Quote the caller's actual words. Write for a text message: plain, short, no markdown.";

export function buildScorecardUserPrompt(session: CallSession): string {
  const s = session.signals;
  const avgDelay = s.callerTurns ? (s.totalResponseDelayMs / s.callerTurns / 1000).toFixed(1) : "0";
  return [
    `Scene: ${session.scenario?.title ?? "unspecified"}. Caller's goal: ${session.scenario?.callerGoal ?? "unspecified"}. Pressure: ${session.pressure} of 5.`,
    `Signals: ${s.callerTurns} caller turns, ${s.fillerWords} filler words, ${s.interruptions} interruptions by the caller, average response delay ${avgDelay}s.`,
    "Transcript:",
    transcriptText(session),
  ].join("\n");
}

/** Deterministic fallback when the model is unavailable, so the call still ends with something useful. */
export function heuristicScorecard(session: CallSession): Scorecard {
  const s = session.signals;
  const callerLines = session.transcript.filter((t) => t.role === "caller").map((t) => t.text);
  const longest = callerLines.reduce((a, b) => (b.length > a.length ? b : a), "");
  const fillerRate = s.callerWords ? s.fillerWords / s.callerWords : 0;
  let score = 60;
  score -= Math.min(20, Math.round(fillerRate * 200));
  score += Math.min(15, s.callerTurns * 2);
  score -= Math.min(10, s.interruptions * 3);
  score = Math.max(5, Math.min(95, score));
  return {
    score,
    headline: score >= 70 ? "Solid round. You held the line more than you folded." : "You showed up. Now tighten the ask.",
    strengths: [s.callerTurns >= 4 ? "You stayed in the conversation through several rounds of pushback." : "You got the ask out early."],
    weak_spots: [fillerRate > 0.05 ? "Filler words crept in when you were challenged." : "Your ask could be more specific and tied to a number or date."],
    best_line: longest.slice(0, 140) || "No caller lines recorded.",
    line_to_try: "Here is my number, here is why, and here is when I'd like an answer.",
    next_pressure: Math.min(5, session.pressure + (score >= 70 ? 1 : 0)),
  };
}

export async function generateScorecard(client: Anthropic, model: string, session: CallSession): Promise<Scorecard> {
  const userPrompt = buildScorecardUserPrompt(session);
  try {
    const response = await client.messages.parse({
      model,
      max_tokens: 1200,
      system: SCORECARD_SYSTEM,
      messages: [{ role: "user", content: userPrompt }],
      output_config: { format: zodOutputFormat(ScorecardSchema) },
    });
    if (response.parsed_output) return response.parsed_output;
    logger.warn("scorecard: parsed_output was null, falling back to free-form JSON");
  } catch (err) {
    if (err instanceof Anthropic.BadRequestError) {
      logger.warn({ error: err.message }, "scorecard: structured output rejected, falling back to free-form JSON");
    } else if (err instanceof Anthropic.APIError) {
      logger.warn({ status: err.status, error: err.message }, "scorecard: API error, falling back to free-form JSON");
    } else {
      logger.warn({ error: err instanceof Error ? err.message : String(err) }, "scorecard: unexpected error");
    }
  }

  try {
    const response = await client.messages.create({
      model,
      max_tokens: 1200,
      system: SCORECARD_SYSTEM + " Respond with a single JSON object with keys score, headline, strengths, weak_spots, best_line, line_to_try, next_pressure and nothing else.",
      messages: [{ role: "user", content: userPrompt }],
    });
    const text = response.content.filter((b): b is Anthropic.TextBlock => b.type === "text").map((b) => b.text).join("");
    const match = text.match(/\{[\s\S]*\}/);
    if (match) {
      const parsed = ScorecardSchema.safeParse(JSON.parse(match[0]));
      if (parsed.success) return parsed.data;
    }
  } catch (err) {
    logger.warn({ error: err instanceof Error ? err.message : String(err) }, "scorecard: free-form fallback failed");
  }
  return heuristicScorecard(session);
}

/** Text-message rendering of the scorecard. Plain text, under 480 characters where possible. */
export function formatScorecardMessage(session: CallSession, card: Scorecard, callbackNumber: string): string {
  const title = session.scenario?.title ?? "Rehearsal";
  const lines = [
    `Pushback scorecard. ${title}, pressure ${session.pressure}/5: ${card.score}/100.`,
    card.headline,
    `Worked: ${card.strengths[0] ?? ""}`,
    `Cost you: ${card.weak_spots[0] ?? ""}`,
    `Try next time: "${card.line_to_try}"`,
  ];
  if (callbackNumber) lines.push(`Round two at pressure ${card.next_pressure}: call ${callbackNumber}.`);
  return lines.filter(Boolean).join("\n");
}
