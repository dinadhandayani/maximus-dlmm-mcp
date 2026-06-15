import type { Database } from "better-sqlite3";
import type { SnapshotRow } from "../types.js";

export interface InsertSnapshotInput {
  position_id: string;
  ts: number;
  pnl_pct: number;
  active_bin: number;
  in_range: boolean;
  fees_sol: number;
}

export function insertSnapshot(db: Database, s: InsertSnapshotInput): void {
  db.prepare(
    `INSERT INTO snapshots (position_id, ts, pnl_pct, active_bin, in_range, fees_sol)
     VALUES (@position_id, @ts, @pnl_pct, @active_bin, @in_range, @fees_sol)`,
  ).run({ ...s, in_range: s.in_range ? 1 : 0 });
}

export function latestSnapshot(db: Database, positionId: string): SnapshotRow | undefined {
  return db
    .prepare("SELECT * FROM snapshots WHERE position_id = ? ORDER BY ts DESC, id DESC LIMIT 1")
    .get(positionId) as SnapshotRow | undefined;
}

export function recentSnapshots(db: Database, positionId: string, limit: number): SnapshotRow[] {
  return db
    .prepare("SELECT * FROM snapshots WHERE position_id = ? ORDER BY ts DESC, id DESC LIMIT ?")
    .all(positionId, limit) as SnapshotRow[];
}
