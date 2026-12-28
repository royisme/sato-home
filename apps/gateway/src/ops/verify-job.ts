// The gateway verifies its own builds (s-verify-4): a host job that runs the real verifier once
// per new build, without the owner.
//
// A run starts when the build the gateway runs is new (this process's run file names a head that
// differs from the head of the last run), the gateway has been up ten minutes, no task is active
// and the day holds fewer than three runs. The job spawns `bun run verify:real smoke` as a
// detached child, so the host tick never waits for it and the gateway's exit never kills it. The
// head is written when the run starts, so a crashed run never loops.
//
// Every case that failed becomes one notification: kind `reminder`, so the quiet hours hold it
// until morning, and the controller announces it to the owner.
//
// Callers: `ops/host-jobs.ts` (the host job) and `ops/verify-job.test.ts` (the fakes).

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { noteDate } from "../agent/memory";
import { ACTIVE_SQL } from "../agent/task-model";
import type { TaskController } from "../agent/tools";
import { homeDir, writeAtomic } from "../config/store";
import type { Notifier } from "../reach/notify";
import { EXECUTOR_CASES, SMOKE_CASES, verifyDir } from "../verify/run";
import { createStageLog } from "./log";

const stage = createStageLog("ops/verify-job.ts");

/** The gateway must be up this long before it verifies the build it runs. */
const UPTIME_MS = 10 * 60 * 1000;

/** The verify runs of one day; the fourth is skipped. */
const MAX_RUNS_PER_DAY = 3;

/**
 * The cases a smoke run asks for: the read-only cases and the executor's.
 */
export const smokeCases = (): string[] => [...SMOKE_CASES, ...EXECUTOR_CASES];

/** The head of a build, short enough for a line the owner reads. */
const shortHead = (head: string): string => head.slice(0, 7);

/** This process's run file: the head the gateway runs and when it started. */
const readBuild = (home: string): { head?: string; startedAt?: number } => {
  try {
    const record = JSON.parse(readFileSync(join(home, `run-${process.pid}.json`), "utf8")) as {
      head?: unknown;
      startedAt?: unknown;
    };
    return {
      ...(typeof record.head === "string" ? { head: record.head } : {}),
      ...(typeof record.startedAt === "number" ? { startedAt: record.startedAt } : {}),
    };
  } catch {
    return {};
  }
};

/** The head of the last verify run; a run writes it when it starts. */
const readLastHead = (dir: string): string | undefined => {
  try {
    return readFileSync(join(dir, "last-head"), "utf8").trim();
  } catch {
    return undefined;
  }
};

/** The runs of the day: the day key and how many ran. */
const readRuns = (dir: string): { day: string; count: number } => {
  try {
    const record = JSON.parse(readFileSync(join(dir, "runs.json"), "utf8")) as { day?: unknown; count?: unknown };
    return {
      day: typeof record.day === "string" ? record.day : "",
      count: typeof record.count === "number" ? record.count : 0,
    };
  } catch {
    return { day: "", count: 0 };
  }
};

/** The verdicts of the run that just finished: the files written at or after it started. */
const readResults = (
  dir: string,
  asked: string[],
  since: number,
): { case: string; status: string; reason: string }[] => {
  const results: { case: string; status: string; reason: string }[] = [];
  for (const name of asked) {
    try {
      const record = JSON.parse(readFileSync(join(dir, `${name}.json`), "utf8")) as {
        status?: unknown;
        reason?: unknown;
        at?: unknown;
      };
      if (typeof record.at !== "number" || record.at < since) continue;
      if (typeof record.status !== "string") continue;
      results.push({
        case: name,
        status: record.status,
        reason: typeof record.reason === "string" ? record.reason : "",
      });
    } catch { /* a file that does not read is not a verdict */ }
  }
  return results;
};

/** The verify run: a detached child, so the gateway's exit never kills it. */
const spawnVerify = (): { exited: Promise<number> } => {
  const child = Bun.spawn(["bun", "run", "verify:real", "smoke"], {
    cwd: process.cwd(),
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  child.unref();
  return { exited: child.exited };
};

export type VerifyJobDeps = {
  /** The gateway's database: a task that runs now keeps the turn, so no run starts. */
  database: SqliteDatabase;
  /** The notifier the failure row goes into. */
  notifier: Pick<Notifier, "enqueue">;
  /** The controller that announces the row to the owner. */
  controller: Pick<TaskController, "announce">;
  /** `~/.homeagent`: this process's run file and the verify dir. */
  home?: string;
  /** The cases the smoke run asks for. */
  cases: () => string[];
  /** The verify run itself; a test scripts it. */
  spawn?: () => { exited: Promise<number> };
};

export type VerifyJob = {
  /** The host tick's body: it starts a run when the build is new. */
  run(now: number): Promise<void>;
  /** The run in flight: it resolves when the failures have been announced. */
  readonly pending: Promise<void>;
};

export function createVerifyJob(deps: VerifyJobDeps): VerifyJob {
  const home = deps.home ?? homeDir();
  const dir = verifyDir(home);
  const cases = deps.cases;
  const spawn = deps.spawn ?? spawnVerify;
  let pending: Promise<void> = Promise.resolve();

  /** The one row a failed case gets, and the announcement of it. */
  const announce = async (head: string, result: { case: string; reason: string }): Promise<void> => {
    const notification = await deps.notifier.enqueue({
      id: `n-${crypto.randomUUID()}`,
      taskId: `verify:${head}`,
      revision: 0,
      kind: "reminder",
      priority: 1,
      text: `Verify ${result.case} failed on ${shortHead(head)}: ${result.reason}`,
    });
    await deps.controller.announce?.(notification);
  };

  const run = async (at: number): Promise<void> => {
    // A task that runs now keeps the turn: the verify run waits for a later tick.
    if ((await deps.database.get(ACTIVE_SQL)) !== undefined) return;
    const build = readBuild(home);
    const head = build.head;
    if (head === undefined || build.startedAt === undefined) return;
    if (at - build.startedAt < UPTIME_MS) return;
    if (readLastHead(dir) === head) return;
    const day = noteDate(new Date(at));
    const runs = readRuns(dir);
    const count = runs.day === day ? runs.count : 0;
    if (count >= MAX_RUNS_PER_DAY) return;
    const asked = cases();
    // The head is written before the child starts: a crashed run never loops.
    writeAtomic(join(dir, "last-head"), `${head}\n`);
    writeAtomic(join(dir, "runs.json"), `${JSON.stringify({ day, count: count + 1 })}\n`);
    pending = spawn()
      .exited.then(async () => {
        for (const result of readResults(dir, asked, at)) {
          if (result.status !== "fail") continue;
          await announce(head, result);
        }
      })
      .catch((error) => {
        stage("verify_failed", { message: error instanceof Error ? error.message : String(error) });
      });
  };

  return {
    run,
    get pending(): Promise<void> {
      return pending;
    },
  };
}
