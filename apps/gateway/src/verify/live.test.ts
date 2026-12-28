// The real cases on fakes (s-verify-1): a temp HOMEAGENT_HOME with good files passes every case,
// and each planted defect — a broken ndjson line, an environment value in the mirror, an old
// head, a stale tick.json, a job with ten failures — fails exactly its case. The git, the clock,
// the pid check and the database are the seams, so no test reaches a repository or a gateway.

import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { noteDate } from "../agent/memory";
// The registry (s-quota-2 adds the quota case to the four read-only ones).
import { verifyCases, type VerifyDeps } from "./run";
import { readOnlyDatabase } from "./live";

const dirs: string[] = [];
const temporaryHome = () => {
  mkdirSync(".local", { recursive: true });
  const home = mkdtempSync(join(process.cwd(), ".local", "verify-"));
  dirs.push(home);
  return home;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const NOW = Date.parse("2026-11-07T10:00:00Z");
const HEAD = "47e1a028e61202f76d899fd103e82a98ba9bc09b";
const OTHER = "0123456789abcdef0123456789abcdef01234567";
const PID = 424_242;

const goodLines = (): string[] => [
  JSON.stringify({ ts: new Date(NOW).toISOString(), scope: "ops", level: "info", fields: { stage: "recovery", killed: 0 }, origin: "run.ts" }),
  JSON.stringify({ ts: new Date(NOW).toISOString(), scope: "ops", level: "info", fields: { stage: "self_restart", from: OTHER, to: HEAD }, origin: "self-restart.ts" }),
  // A failed task's collected text (s-quota-2): a healthy mirror holds these, and the quota case
  // reads the one real sample it is given.
  JSON.stringify({ ts: new Date(NOW).toISOString(), scope: "agent", level: "info", fields: { stage: "task_failed_text", task: "t-1", model: "magpie/group/deepseek-flash", text: "Claude usage limit reached. Your usage limit resets 1:20am." }, taskId: "t-1", origin: "task-round.ts" }),
];

type Fixture = { home: string; deps: VerifyDeps };

const fixture = (over: {
  ndjson?: string[] | null;
  envValues?: string[];
  tick?: unknown;
  head?: string;
  headAt?: number;
  alive?: boolean;
  now?(): number;
} = {}): Fixture => {
  const home = temporaryHome();
  mkdirSync(join(home, "logs"), { recursive: true });
  // `ndjson: null` leaves the day's file absent (s-fix-log-1): the log case must read that as ok.
  if (over.ndjson !== null)
    writeFileSync(join(home, "logs", `gateway-${noteDate(new Date(NOW))}.ndjson`), `${(over.ndjson ?? goodLines()).join("\n")}\n`);
  writeFileSync(join(home, `run-${PID}.json`), JSON.stringify({ startedAt: NOW - 60_000, head: HEAD, status: "running" }));
  writeFileSync(join(home, "tick.json"), JSON.stringify(over.tick ?? { at: NOW - 20_000, jobs: { reminders: { okAt: NOW - 20_000, failures: 0 } } }));
  const dbPath = join(home, "gateway.sqlite");
  const db = new Database(dbPath);
  db.exec("CREATE TABLE ha_tasks (id TEXT, project TEXT, worktree_path TEXT, created_at INTEGER, state TEXT)");
  db.close();
  return {
    home,
    deps: {
      home,
      now: over.now ?? (() => NOW),
      timeZone: "America/Toronto",
      head: async () => over.head ?? HEAD,
      headAt: async () => over.headAt ?? NOW - 60_000,
      alive: (pid) => (over.alive ?? true) && pid === PID,
      database: () => readOnlyDatabase(dbPath),
      envValues: over.envValues ?? [],
      canary: async () => ({ ok: true, reason: "canary fixture passed" }),
    },
  };
};

test("every live case passes on good files", async () => {
  const { deps } = fixture();
  // The registry's executor cases (s-verify-2) need a real scratch repo and their own scripts;
  // verify/exec-cases.test.ts covers them, so this loop stays on the live cases.
  for (const name of Object.keys(verifyCases)) {
    expect((await verifyCases[name]!(deps)).status).toBe("ok");
  }
});

test("a missing day file passes the log case as no lines yet today", async () => {
  const { deps } = fixture({ ndjson: null });
  const outcome = await verifyCases.log(deps);
  expect(outcome.status).toBe("ok");
  expect(outcome.reason).toBe("no log lines yet today");
});

test("a broken ndjson line fails the log case", async () => {
  const { deps } = fixture({ ndjson: [...goodLines(), "{\"broken"] });
  const outcome = await verifyCases.log(deps);
  expect(outcome.status).toBe("fail");
  expect(outcome.reason).toContain("line 4 does not parse");
});

test("a line without ts/scope/origin fails the log case", async () => {
  const line = JSON.stringify({ level: "info", fields: { stage: "recovery" } });
  const { deps } = fixture({ ndjson: [...goodLines(), line] });
  const outcome = await verifyCases.log(deps);
  expect(outcome.status).toBe("fail");
  expect(outcome.reason).toContain("line 4 has no ts/scope/origin");
});

test("an environment value in the mirror fails the log case", async () => {
  const planted = "env-value-planted-99";
  const line = JSON.stringify({ ts: new Date(NOW).toISOString(), scope: "reach", level: "info", fields: { stage: "telegram_files_failed", reason: `upload refused ${planted}` }, origin: "telegram-files.ts" });
  const { deps } = fixture({ ndjson: [...goodLines(), line], envValues: [planted] });
  const outcome = await verifyCases.log(deps);
  expect(outcome.status).toBe("fail");
  expect(outcome.reason).toContain("line 4 carries an environment value");
});

test("an old head with no live run at it fails the self case", async () => {
  const { deps } = fixture({ head: OTHER, headAt: NOW - 40 * 60_000 });
  const outcome = await verifyCases.self(deps);
  expect(outcome.status).toBe("fail");
  expect(outcome.reason).toContain(`run ${PID} is at ${HEAD}`);
  expect(outcome.reason).toContain(`HEAD is ${OTHER}`);
});

test("a fresh HEAD still passes the self case with no run file at it", async () => {
  const { deps } = fixture({ head: OTHER, headAt: NOW - 10 * 60_000 });
  expect((await verifyCases.self(deps)).status).toBe("ok");
});

test("a stale tick.json fails the tick case", async () => {
  const { deps } = fixture({ tick: { at: NOW - 120_000, jobs: { reminders: { failures: 0 } } } });
  const outcome = await verifyCases.tick(deps);
  expect(outcome.status).toBe("fail");
  expect(outcome.reason).toContain("120 s old");
});

test("a job with ten failures fails the tick case", async () => {
  const { deps } = fixture({ tick: { at: NOW - 20_000, jobs: { reminders: { failures: 0 }, dream: { failures: 10 } } } });
  const outcome = await verifyCases.tick(deps);
  expect(outcome.status).toBe("fail");
  expect(outcome.reason).toBe("job dream has 10 failures");
});
