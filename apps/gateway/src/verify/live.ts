// The real cases (s-verify-1): `canary` runs `runCanary`, and the three others are read-only looks
// at the gateway's own state — today's ndjson mirror, the running build's run file and
// `tick.json`. None writes the gateway's database or restarts anything; the gateway's sqlite is
// opened read-only.
//
// Callers: `verify/run.ts` (the registry) and `cli/verify.ts` (the real seams).

import type { SqliteDatabase, SqliteValue } from "@earendil-works/pi-durable/storage/sqlite";
import { Database } from "bun:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { noteDate } from "../agent/memory";
import { runCanary } from "../ops/canary";
import type { VerifyCase, VerifyOutcome } from "./run";

const ok = (reason: string): VerifyOutcome => ({ status: "ok", reason });
const fail = (reason: string): VerifyOutcome => ({ status: "fail", reason });

/**
 * The gateway's own sqlite opened read-only (`create: false`, so a missing file refuses to open):
 * a live case reads it and never writes it, and a write attempt fails inside sqlite itself.
 */
export function readOnlyDatabase(path: string): SqliteDatabase {
  const sqlite = new Database(path, { readonly: true, create: false });
  const adapter: SqliteDatabase = {
    exec: async (sql) => {
      sqlite.exec(sql);
    },
    run: async (sql: string, ...params: SqliteValue[]) => {
      sqlite.query(sql).run(...params);
    },
    runCounted: async (sql: string, ...params: SqliteValue[]) => sqlite.query(sql).run(...params).changes,
    get: async <T extends object>(sql: string, ...params: SqliteValue[]) =>
      (sqlite.query(sql).get(...params) as T | null) ?? undefined,
    all: async <T extends object>(sql: string, ...params: SqliteValue[]) => sqlite.query(sql).all(...params) as T[],
    transaction: (callback) => callback(adapter),
    close: async () => {
      sqlite.close();
    },
  };
  return adapter;
}

/** The canary: the real one, unwrapped, so a run never depends on money. */
const canary: VerifyCase = async (deps) => {
  const state = await deps.canary({ home: deps.home });
  return { status: state.ok ? "ok" : "fail", reason: state.reason };
};

/** Today's ndjson parses line by line, each line has ts/scope/origin, and no env value appears. */
const log: VerifyCase = async (deps) => {
  const file = join(deps.home, "logs", `gateway-${noteDate(new Date(deps.now()))}.ndjson`);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    // The date can roll between midnight and the gateway's first line of the new day (s-fix-log-1):
    // a missing file is an empty mirror, any other read error is still a failed case.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return ok("no log lines yet today");
    throw error;
  }
  const lines = (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const where = `line ${index + 1}`;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return fail(`${where} does not parse`);
    }
    const record = parsed as Record<string, unknown>;
    if (record.ts === undefined || record.scope === undefined || record.origin === undefined)
      return fail(`${where} has no ts/scope/origin`);
    if (deps.envValues.some((value) => line.includes(value)))
      return fail(`${where} carries an environment value`);
  }
  return ok(`${lines.length} lines parse clean`);
};

/** The newest run file with a live pid is at this checkout's HEAD, or HEAD itself is under 30 min. */
const self: VerifyCase = async (deps) => {
  const head = await deps.head();
  const runs: { pid: number; startedAt: number; head?: string }[] = [];
  for (const name of readdirSync(deps.home)) {
    const pid = /^run-(\d+)\.json$/.exec(name)?.[1];
    if (pid === undefined) continue;
    try {
      const record = JSON.parse(readFileSync(join(deps.home, name), "utf8")) as { startedAt?: unknown; head?: unknown };
      if (typeof record.startedAt !== "number") continue;
      runs.push({
        pid: Number(pid),
        startedAt: record.startedAt,
        head: typeof record.head === "string" ? record.head : undefined,
      });
    } catch { /* a run file that does not read cannot name a build */ }
  }
  const live = runs.filter((run) => deps.alive(run.pid)).sort((left, right) => right.startedAt - left.startedAt);
  if (head !== undefined && live[0]?.head === head) return ok(`run ${live[0]!.pid} is at ${head}`);
  const headAt = await deps.headAt();
  if (headAt !== undefined && deps.now() - headAt < 30 * 60_000)
    return ok(`HEAD is ${Math.round((deps.now() - headAt) / 60_000)} min old`);
  return fail(
    live[0] === undefined
      ? "no run file has a live pid"
      : head === undefined
        ? "git cannot name this checkout's HEAD"
        : `run ${live[0]!.pid} is at ${live[0]!.head ?? "no head"}, HEAD is ${head}`,
  );
};

/** tick.json is under 90 s old and no job has reached ten failures. */
const tick: VerifyCase = async (deps) => {
  const state = JSON.parse(readFileSync(join(deps.home, "tick.json"), "utf8")) as { at?: unknown; jobs?: unknown };
  if (typeof state.at !== "number") return fail("tick.json has no at");
  const age = deps.now() - state.at;
  if (age >= 90_000) return fail(`tick.json is ${Math.round(age / 1000)} s old`);
  const jobs = typeof state.jobs === "object" && state.jobs !== null
    ? Object.entries(state.jobs as Record<string, { failures?: unknown }>)
    : [];
  const worst = jobs.find(([, job]) => typeof job?.failures === "number" && job.failures >= 10);
  if (worst !== undefined) return fail(`job ${worst[0]} has ${worst[1]!.failures} failures`);
  return ok(`tick is ${Math.round(age / 1000)} s old, ${jobs.length} jobs`);
};

/** The HEAD commit's time in epoch ms; undefined when git cannot say. */
export const headCommitAt = (dir: string) => async (): Promise<number | undefined> => {
  const child = Bun.spawn(["git", "log", "-1", "--format=%ct"], { cwd: dir, stdout: "pipe", stderr: "ignore" });
  const out = (await new Response(child.stdout).text()).trim();
  return (await child.exited) === 0 && /^\d+$/.test(out) ? Number(out) * 1000 : undefined;
};

export const verifyCases: Record<string, VerifyCase> = { canary, log, self, tick };
