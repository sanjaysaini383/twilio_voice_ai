import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";

export interface CallerRow {
  phone: string;
  name: string | null;
  first_seen_at: string;
  last_seen_at: string;
  call_count: number;
}

export interface TranscriptEntry {
  at: string;
  role: "caller" | "agent" | "tool" | "system";
  speaker?: string;
  text: string;
}

export interface Scorecard {
  score: number;
  headline: string;
  strengths: string[];
  weak_spots: string[];
  best_line: string;
  line_to_try: string;
  next_pressure: number;
}

export interface SessionRow {
  id: string;
  call_sid: string | null;
  phone: string;
  direction: string;
  scenario_id: string | null;
  scenario_title: string | null;
  pressure: number;
  started_at: string;
  ended_at: string | null;
  turns: number;
  transcript: TranscriptEntry[];
  scorecard: Scorecard | null;
  signals: Record<string, number>;
}

export interface CallbackRow {
  id: string;
  phone: string;
  scenario_id: string | null;
  note: string | null;
  due_at: string;
  status: "pending" | "placed" | "skipped" | "failed";
  created_at: string;
  placed_call_sid: string | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS callers (
  phone TEXT PRIMARY KEY,
  name TEXT,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  call_count INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  call_sid TEXT,
  phone TEXT NOT NULL,
  direction TEXT NOT NULL,
  scenario_id TEXT,
  scenario_title TEXT,
  pressure INTEGER NOT NULL DEFAULT 2,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  turns INTEGER NOT NULL DEFAULT 0,
  transcript_json TEXT NOT NULL DEFAULT '[]',
  scorecard_json TEXT,
  signals_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_sessions_phone ON sessions(phone, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_call_sid ON sessions(call_sid);
CREATE TABLE IF NOT EXISTS callbacks (
  id TEXT PRIMARY KEY,
  phone TEXT NOT NULL,
  scenario_id TEXT,
  note TEXT,
  due_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  placed_call_sid TEXT
);
CREATE INDEX IF NOT EXISTS idx_callbacks_due ON callbacks(status, due_at);
`;

const nowIso = () => new Date().toISOString();

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || raw.length === 0) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/**
 * Persistent state for Pushback, backed by the SQLite engine that ships with Node 22+.
 * No native build step, which keeps the repo clone-and-run for judges.
 */
export class Store {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  // ---- callers -------------------------------------------------------------

  touchCaller(phone: string, name?: string | null): CallerRow {
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO callers (phone, name, first_seen_at, last_seen_at, call_count)
         VALUES (?, ?, ?, ?, 1)
         ON CONFLICT(phone) DO UPDATE SET
           last_seen_at = excluded.last_seen_at,
           call_count = callers.call_count + 1,
           name = COALESCE(excluded.name, callers.name)`,
      )
      .run(phone, name ?? null, ts, ts);
    return this.getCaller(phone)!;
  }

  getCaller(phone: string): CallerRow | null {
    const row = this.db.prepare(`SELECT * FROM callers WHERE phone = ?`).get(phone) as CallerRow | undefined;
    return row ?? null;
  }

  setCallerName(phone: string, name: string): void {
    this.db.prepare(`UPDATE callers SET name = ? WHERE phone = ?`).run(name, phone);
  }

  // ---- sessions ------------------------------------------------------------

  createSession(input: { callSid: string | null; phone: string; direction: string }): SessionRow {
    const id = randomUUID();
    const ts = nowIso();
    this.db
      .prepare(`INSERT INTO sessions (id, call_sid, phone, direction, started_at) VALUES (?, ?, ?, ?, ?)`)
      .run(id, input.callSid, input.phone, input.direction, ts);
    return this.getSession(id)!;
  }

  getSession(id: string): SessionRow | null {
    const row = this.db.prepare(`SELECT * FROM sessions WHERE id = ?`).get(id);
    return row ? this.hydrateSession(row as Record<string, unknown>) : null;
  }

  getSessionByCallSid(callSid: string): SessionRow | null {
    const row = this.db.prepare(`SELECT * FROM sessions WHERE call_sid = ? ORDER BY started_at DESC LIMIT 1`).get(callSid);
    return row ? this.hydrateSession(row as Record<string, unknown>) : null;
  }

  updateSession(
    id: string,
    patch: Partial<{
      scenario_id: string | null;
      scenario_title: string | null;
      pressure: number;
      turns: number;
      transcript: TranscriptEntry[];
      signals: Record<string, number>;
      scorecard: Scorecard | null;
      ended_at: string | null;
      call_sid: string | null;
    }>,
  ): void {
    const sets: string[] = [];
    const values: Array<string | number | null> = [];
    const push = (col: string, v: string | number | null) => {
      sets.push(`${col} = ?`);
      values.push(v);
    };
    if (patch.scenario_id !== undefined) push("scenario_id", patch.scenario_id);
    if (patch.scenario_title !== undefined) push("scenario_title", patch.scenario_title);
    if (patch.pressure !== undefined) push("pressure", patch.pressure);
    if (patch.turns !== undefined) push("turns", patch.turns);
    if (patch.transcript !== undefined) push("transcript_json", JSON.stringify(patch.transcript));
    if (patch.signals !== undefined) push("signals_json", JSON.stringify(patch.signals));
    if (patch.scorecard !== undefined) push("scorecard_json", patch.scorecard ? JSON.stringify(patch.scorecard) : null);
    if (patch.ended_at !== undefined) push("ended_at", patch.ended_at);
    if (patch.call_sid !== undefined) push("call_sid", patch.call_sid);
    if (sets.length === 0) return;
    values.push(id);
    this.db.prepare(`UPDATE sessions SET ${sets.join(", ")} WHERE id = ?`).run(...values);
  }

  recentSessionsForPhone(phone: string, limit = 3): SessionRow[] {
    const rows = this.db
      .prepare(`SELECT * FROM sessions WHERE phone = ? AND ended_at IS NOT NULL ORDER BY started_at DESC LIMIT ?`)
      .all(phone, limit);
    return rows.map((r) => this.hydrateSession(r as Record<string, unknown>));
  }

  recentSessions(limit = 10): SessionRow[] {
    const rows = this.db.prepare(`SELECT * FROM sessions ORDER BY started_at DESC LIMIT ?`).all(limit);
    return rows.map((r) => this.hydrateSession(r as Record<string, unknown>));
  }

  private hydrateSession(row: Record<string, unknown>): SessionRow {
    return {
      id: String(row.id),
      call_sid: (row.call_sid as string | null) ?? null,
      phone: String(row.phone),
      direction: String(row.direction),
      scenario_id: (row.scenario_id as string | null) ?? null,
      scenario_title: (row.scenario_title as string | null) ?? null,
      pressure: Number(row.pressure ?? 2),
      started_at: String(row.started_at),
      ended_at: (row.ended_at as string | null) ?? null,
      turns: Number(row.turns ?? 0),
      transcript: parseJson<TranscriptEntry[]>(row.transcript_json, []),
      scorecard: parseJson<Scorecard | null>(row.scorecard_json, null),
      signals: parseJson<Record<string, number>>(row.signals_json, {}),
    };
  }

  // ---- callbacks -----------------------------------------------------------

  scheduleCallback(input: { phone: string; scenarioId: string | null; note: string | null; dueAt: Date }): CallbackRow {
    const id = randomUUID();
    this.db
      .prepare(`INSERT INTO callbacks (id, phone, scenario_id, note, due_at, status, created_at) VALUES (?, ?, ?, ?, ?, 'pending', ?)`)
      .run(id, input.phone, input.scenarioId, input.note, input.dueAt.toISOString(), nowIso());
    return this.getCallback(id)!;
  }

  getCallback(id: string): CallbackRow | null {
    const row = this.db.prepare(`SELECT * FROM callbacks WHERE id = ?`).get(id) as CallbackRow | undefined;
    return row ?? null;
  }

  dueCallbacks(now: Date = new Date()): CallbackRow[] {
    return this.db
      .prepare(`SELECT * FROM callbacks WHERE status = 'pending' AND due_at <= ? ORDER BY due_at ASC LIMIT 20`)
      .all(now.toISOString()) as unknown as CallbackRow[];
  }

  pendingCallbacksForPhone(phone: string): CallbackRow[] {
    return this.db
      .prepare(`SELECT * FROM callbacks WHERE status = 'pending' AND phone = ? ORDER BY due_at ASC`)
      .all(phone) as unknown as CallbackRow[];
  }

  markCallback(id: string, status: CallbackRow["status"], placedCallSid: string | null = null): void {
    this.db.prepare(`UPDATE callbacks SET status = ?, placed_call_sid = ? WHERE id = ?`).run(status, placedCallSid, id);
  }
}
