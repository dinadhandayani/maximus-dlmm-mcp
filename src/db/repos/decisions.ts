import type { Database } from "better-sqlite3";
import type { DecisionActor, DecisionRow } from "../types.js";

export interface AppendDecisionInput {
  ts: number;
  actor: DecisionActor;
  action: string;
  pool: string | null;
  position_id: string | null;
  summary: string;
  reason: string;
  metrics: unknown;
}

export interface DecisionView extends Omit<DecisionRow, "metrics"> {
  metrics: unknown;
}

export function appendDecision(db: Database, d: AppendDecisionInput): void {
  db.prepare(
    `INSERT INTO decisions (ts, actor, action, pool, position_id, summary, reason, metrics)
     VALUES (@ts, @actor, @action, @pool, @position_id, @summary, @reason, @metrics)`,
  ).run({ ...d, metrics: JSON.stringify(d.metrics ?? {}) });
}

export function recentDecisions(db: Database, limit: number): DecisionView[] {
  const rows = db
    .prepare("SELECT * FROM decisions ORDER BY ts DESC, id DESC LIMIT ?")
    .all(limit) as DecisionRow[];
  return rows.map((r) => ({ ...r, metrics: JSON.parse(r.metrics) }));
}
