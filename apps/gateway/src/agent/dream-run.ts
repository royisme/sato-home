// The dream's stored cursor, local-day due check and detached, once-a-day gate.
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { noteDate, type Stage } from "./memory";

/** The local hour the dream becomes due: once per local day, after this hour. */
export const DREAM_HOUR = 3;

export type DreamRow = {
  cursor?: string;
  lastRunAt?: number;
  lastStatus?: string;
  lastDoneDay?: string;
};

export async function readDreamRow(database: SqliteDatabase): Promise<DreamRow> {
  const row = await database.get<{
    cursor: string | null;
    last_run_at: number | null;
    last_status: string | null;
    last_done_day: string | null;
  }>("SELECT cursor, last_run_at, last_status, last_done_day FROM ha_dream WHERE id = 1");
  if (row === undefined) return {};
  return {
    ...(row.cursor === null ? {} : { cursor: row.cursor }),
    ...(row.last_run_at === null ? {} : { lastRunAt: row.last_run_at }),
    ...(row.last_status === null ? {} : { lastStatus: row.last_status }),
    ...(row.last_done_day === null ? {} : { lastDoneDay: row.last_done_day }),
  };
}

/** True once per local day after 03:00. */
export function dreamDue(now: number, lastRunAt: number | undefined): boolean {
  const at = new Date(now);
  if (at.getHours() < DREAM_HOUR) return false;
  if (lastRunAt === undefined) return true;
  return noteDate(at) !== noteDate(new Date(lastRunAt));
}

export type DreamTick = "started" | "not_due" | "running";
export type DreamLoopDeps = {
  gate: { running: boolean; day?: string };
  now(): number;
  readState(): Promise<DreamRow>;
  run(): Promise<{ status: string }>;
  onStage?: Stage;
};

/** Claim before awaiting; a thrown turn clears the day so the next tick may retry. */
export async function maybeDream(deps: DreamLoopDeps): Promise<DreamTick> {
  const onStage = deps.onStage ?? (() => {});
  if (deps.gate.running) return "running";
  deps.gate.running = true;
  const now = deps.now();
  const day = noteDate(new Date(now));
  if (deps.gate.day === day) {
    deps.gate.running = false;
    return "not_due";
  }
  let state: DreamRow;
  try {
    state = await deps.readState();
  } catch (error) {
    onStage("dream_state_failed", { message: error instanceof Error ? error.message : String(error) });
    deps.gate.running = false;
    return "not_due";
  }
  if (state.lastDoneDay === day || !dreamDue(now, state.lastRunAt)) {
    deps.gate.running = false;
    return "not_due";
  }
  deps.gate.day = day;
  void Promise.resolve()
    .then(() => deps.run())
    .then(
      (result) => onStage("dream_done", { status: result.status }),
      (error) => {
        if (deps.gate.day === day) deps.gate.day = undefined;
        onStage("dream_failed", {
          message: error instanceof Error ? error.message : String(error),
        });
      },
    )
    .catch(() => undefined)
    .finally(() => {
      deps.gate.running = false;
    });
  return "started";
}
