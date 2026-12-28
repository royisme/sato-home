// The review round of the Skill Loop (s-loop-4) against a real sqlite for the task rows and a real
// library directory, with a scripted executor in place of pi: `reviewDue`'s gate, the fork's launch,
// the card denial, the two stops (16 tool calls, 5 minutes), the one `skill_review` event, and
// `afterTask` reviewing a long task once and running nothing else.

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { openDb } from "../db/open";
import type { PiStartParams } from "../executor/pi-session";
import type { TaskEvent } from "../executor/types";
import {
  REVIEW_MAX_TOOL_CALLS, REVIEW_PROMPT, REVIEW_TIMEOUT_MS, reviewDue, runSkillReview, type ReviewDeps,
} from "./skill-review";
import { createSkillLoop, ensureSkillLibrary } from "./skill-loop";
import { NOTES_DIR, noteList } from "./tool-notes";
import { STALL_RESULT_TEXT } from "./stall";

const dirs: string[] = [];
const closers: (() => void)[] = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const temp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};
const put = (root: string, path: string, text: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};
const CANARY = "skills/canary/SKILL.md";
const skill = (body: string) => `---\nname: canary\ndescription: Leave a canary when asked\n---\n\n${body}\n`;
const seeded = () => {
  const root = temp("review-lib-");
  put(root, CANARY, skill("Write canary to skill.txt."));
  ensureSkillLibrary(root);
  put(root, `${NOTES_DIR}/a.md`, "# Machine note\nA body is not part of the list.\n");
  return root;
};
const openDatabase = async (): Promise<SqliteDatabase> => {
  const opened = await openDb(join(temp("review-db-"), "tasks.sqlite"));
  closers.push(() => opened.close());
  return opened.database;
};

type Call = { tool: string; input: unknown };
const reads = (count: number): Call[] => Array.from({ length: count }, (_, index) => ({ tool: "read", input: { path: `/tmp/f${index}` } }));

/** One task row (pi, completed, with a session) and its events; `options` bends one fact at a time. */
const addTask = async (
  database: SqliteDatabase,
  id: string,
  calls: Call[],
  options: {
    state?: string; executor?: string; result?: Record<string, unknown>; extra?: { kind: string; payload: unknown }[];
  } = {},
) => {
  await database.run(
    `INSERT INTO ha_tasks (id, project, request_key, objective, constraints, acceptance, state, executor, session_id, worktree_path, created_at)
     VALUES (?, 'p', ?, 'o', '[]', '[]', ?, ?, 'sess-1', ?, 0)`,
    id, `key-${id}`, options.state ?? "completed", options.executor ?? "pi", temp("wt-"),
  );
  const events = [
    ...calls.map((call) => ({ kind: "tool_use", payload: { type: "tool_use", id: "c", ...call } })),
    { kind: "result", payload: { type: "result", ok: true, text: "done", costUsd: 0.5, ...options.result } },
    ...(options.extra ?? []),
  ];
  for (const [index, event] of events.entries()) {
    await database.run(
      "INSERT INTO ha_task_events (task, seq, kind, payload, created_at) VALUES (?, ?, ?, ?, 0)",
      id, index + 1, event.kind, JSON.stringify(event.payload),
    );
  }
};
const taskDirOf = async (database: SqliteDatabase, id: string) =>
  (await database.get<{ worktree_path: string }>("SELECT worktree_path FROM ha_tasks WHERE id = ?", id))!.worktree_path;
const reviewEvents = (database: SqliteDatabase, id: string) =>
  database.all<{ payload: string; created_at: number }>(
    "SELECT payload, created_at FROM ha_task_events WHERE task = ? AND kind = 'skill_review' ORDER BY seq", id,
  );

test("reviewDue: a completed pi task with 12 tool calls and no library write is due, a failed one too", async () => {
  const root = seeded();
  const database = await openDatabase();
  await addTask(database, "due", reads(12));
  await addTask(database, "failed", reads(12), { state: "failed", result: { ok: false } });
  expect(await reviewDue(database, root, "due")).toBe(true);
  expect(await reviewDue(database, root, "failed")).toBe(true);
});

test("reviewDue: not for a short task, a library or tool-note write, a stalled, unstarted, cancelled or parked one", async () => {
  const root = seeded();
  const database = await openDatabase();
  await addTask(database, "short", reads(9));
  await addTask(database, "wrote", [...reads(11), { tool: "edit", input: { path: join(root, CANARY) } }]);
  // s-tools-2: a task that only edited the tool notes counts as having written.
  await addTask(database, "tools-wrote", [...reads(11), { tool: "edit", input: { path: join(root, NOTES_DIR, "a.md") } }]);
  await addTask(database, "stalled", reads(12), { state: "failed", result: { ok: false, text: STALL_RESULT_TEXT } });
  await addTask(database, "unstarted", reads(12), { state: "failed", result: { ok: false, startFailed: true } });
  await addTask(database, "cancelled", reads(12), { state: "cancelled" });
  await addTask(database, "parked", reads(12), { state: "needs_attention" });
  for (const id of ["short", "wrote", "tools-wrote", "stalled", "unstarted", "cancelled", "parked"])
    expect([id, await reviewDue(database, root, id)]).toEqual([id, false]);
});

test("reviewDue: not twice, and not for a backend that cannot fork; a Claude task is due", async () => {
  const root = seeded();
  const database = await openDatabase();
  await addTask(database, "again", reads(12), { extra: [{ kind: "skill_review", payload: { toolCalls: 0, text: "", costUsd: 0 } }] });
  await addTask(database, "codex", reads(12), { executor: "codex" });
  await addTask(database, "claude", reads(12), { executor: "claude" });
  await addTask(database, "claude-wrote", [...reads(11), { tool: "Edit", input: { file_path: join(root, CANARY) } }], { executor: "claude" });
  expect(await reviewDue(database, root, "again")).toBe(false);
  expect(await reviewDue(database, root, "codex")).toBe(false);
  expect(await reviewDue(database, root, "claude")).toBe(true);
  expect(await reviewDue(database, root, "claude-wrote")).toBe(false);
});

/** A scripted executor: `script` then, when `hang`, silence until the host cancels it. */
const scripted = (script: TaskEvent[], hang = false) => {
  const seen = { starts: [] as { kind: string; params: PiStartParams }[], answers: [] as [string, string][], cancels: 0 };
  let cancelled = false;
  let release = () => {};
  const released = new Promise<void>((resolve) => { release = resolve; });
  const startExecutor: ReviewDeps["startExecutor"] = (kind, params) => {
    seen.starts.push({ kind, params });
    return {
      sessionId: undefined,
      events: (async function* (): AsyncGenerator<TaskEvent> {
        for (const event of script) {
          if (cancelled) return;
          yield event;
        }
        if (hang) await released;
      })(),
      steer: async () => {},
      answer: (requestId, decision) => { seen.answers.push([requestId, decision]); },
      cancel: async () => { seen.cancels += 1; cancelled = true; release(); },
    };
  };
  return { startExecutor, seen };
};
/** A clock the pacing advances: `sleep` takes one macrotask, so queued events always win a race. */
const clock = () => {
  let at = 1_000;
  return {
    now: () => at,
    sleep: (ms: number) => new Promise<void>((resolve) => setImmediate(() => { at += ms; resolve(); })),
  };
};
const toolUse = (index: number, tool: string, path: string): TaskEvent => ({ type: "tool_use", id: `u${index}`, tool, input: { path } });
const done = (text: string, costUsd = 0.02): TaskEvent => ({ type: "result", ok: true, text, costUsd });

test("runSkillReview forks the task's session with read, edit and write, denies cards and records one event", async () => {
  const root = seeded();
  const database = await openDatabase();
  await addTask(database, "t1", reads(12));
  const worktree = await taskDirOf(database, "t1");
  const { startExecutor, seen } = scripted([
    { type: "init", sessionId: "forked" },
    { type: "approval_request", requestId: "card-1", tool: "write", input: { path: "/etc/hosts" } },
    toolUse(1, "read", join(root, CANARY)),
    toolUse(2, "edit", join(root, CANARY)),
    toolUse(3, "write", join(root, "skills/fresh/SKILL.md")),
    toolUse(4, "write", join(worktree, "notes.md")),
    toolUse(5, "write", join(root, ".git/config")),
    done(`Fixed two skills. ${"x".repeat(600)}`),
  ]);
  const outcome = await runSkillReview(
    { db: database, root, startExecutor, ...clock(), executorModel: () => "magpie/task-model" }, "t1",
  );

  expect(seen.starts).toHaveLength(1);
  const { kind, params } = seen.starts[0]!;
  expect(kind).toBe("pi");
  expect(params).toMatchObject({
    cwd: worktree, model: "magpie/task-model", skillRoot: root, forkSessionId: "sess-1", tools: "read,edit,write",
    prompt: REVIEW_PROMPT(root, noteList(join(root, NOTES_DIR)).join("\n").length, noteList(join(root, NOTES_DIR)).length),
  });
  // The row stays the finished task's: no pid callback, nothing else to overwrite it.
  expect(params.onSpawn).toBeUndefined();
  expect(REVIEW_PROMPT(root, 1072, 11)).toStartWith(`The task above is over. The tool-notes list in a task's brief is 1072 characters of its cap of 4000, for 11 notes in \`${root}/tool-notes/\`. This round is for your skill library \`${root}\` (its skills and its tool notes):`);
  expect(REVIEW_PROMPT(root, 1072, 11)).toContain("Nothing to save");
  expect(REVIEW_PROMPT(root, 1072, 11)).not.toContain("In order");
  expect(seen.answers).toEqual([["card-1", "deny"]]);
  // The fork is closed once, at its result.
  expect(seen.cancels).toBe(1);

  expect(outcome.toolCalls).toBe(5);
  expect(outcome.costUsd).toBe(0.02);
  expect(outcome.text).toHaveLength(500);
  const events = await reviewEvents(database, "t1");
  expect(events).toHaveLength(1);
  expect(JSON.parse(events[0]!.payload)).toEqual({ toolCalls: 5, text: outcome.text, costUsd: 0.02 });
  expect(await reviewDue(database, root, "t1")).toBe(false);
});

test("runSkillReview on a Claude task forks with the Claude params and counts the fork's tool calls", async () => {
  const root = seeded();
  const database = await openDatabase();
  await addTask(database, "tc", reads(12), { executor: "claude" });
  const worktree = await taskDirOf(database, "tc");
  const claudeUse = (index: number, tool: string, file: string): TaskEvent =>
    ({ type: "tool_use", id: `u${index}`, tool, input: { file_path: file } });
  const { startExecutor, seen } = scripted([
    claudeUse(1, "Read", join(root, CANARY)),
    claudeUse(2, "Edit", join(root, CANARY)),
    claudeUse(3, "Write", join(root, "skills/fresh/SKILL.md")),
    claudeUse(4, "Write", join(worktree, "notes.md")),
    claudeUse(5, "Write", join(root, ".git/config")),
    done("Fixed."),
  ]);
  const outcome = await runSkillReview({ db: database, root, startExecutor, ...clock() }, "tc");

  expect(seen.starts).toHaveLength(1);
  const { kind, params } = seen.starts[0]!;
  expect(kind).toBe("claude");
  expect(params).toMatchObject({
    cwd: worktree, skillRoot: root, forkSessionId: "sess-1", tools: ["Read", "Write", "Edit"], maxTurns: 16,
    prompt: REVIEW_PROMPT(root, noteList(join(root, NOTES_DIR)).join("\n").length, noteList(join(root, NOTES_DIR)).length),
  });
  expect(outcome.toolCalls).toBe(5);
});

test("runSkillReview cancels at the 16th tool call, once, and still reports what the 16 wrote", async () => {
  const root = seeded();
  const database = await openDatabase();
  await addTask(database, "t2", reads(12));
  const script: TaskEvent[] = Array.from({ length: 20 }, (_, index) =>
    toolUse(index, "write", join(root, `skills/s${index}/SKILL.md`)));
  const { startExecutor, seen } = scripted([...script, done("never read")]);
  const outcome = await runSkillReview({ db: database, root, startExecutor, ...clock() }, "t2");

  expect(REVIEW_MAX_TOOL_CALLS).toBe(16);
  expect(seen.cancels).toBe(1);
  expect(outcome.toolCalls).toBe(16);
  expect(await reviewEvents(database, "t2")).toHaveLength(1);
});

test("runSkillReview cancels a silent review when the five minutes are up", async () => {
  const root = seeded();
  const database = await openDatabase();
  await addTask(database, "t3", reads(12));
  const { startExecutor, seen } = scripted([toolUse(1, "write", join(root, "skills/slow/SKILL.md"))], true);
  const time = clock();
  const started = time.now();
  const outcome = await runSkillReview({ db: database, root, startExecutor, ...time }, "t3");

  expect(REVIEW_TIMEOUT_MS).toBe(300_000);
  expect(seen.cancels).toBe(1);
  expect(time.now() - started).toBeGreaterThanOrEqual(REVIEW_TIMEOUT_MS);
  expect(outcome.toolCalls).toBe(1);
  expect(await reviewEvents(database, "t3")).toHaveLength(1);
});

test("runSkillReview closes the fork at its result instead of waiting for a stream that stays open", async () => {
  const root = seeded();
  const database = await openDatabase();
  await addTask(database, "t6", reads(12));
  // Like pi's RPC stream after agent_settled: the result arrives and the events never end by themselves.
  const { startExecutor, seen } = scripted([done("Nothing to save")], true);
  const time = clock();
  const started = time.now();
  const outcome = await runSkillReview({ db: database, root, startExecutor, ...time }, "t6");

  expect(outcome.text).toBe("Nothing to save");
  expect(seen.cancels).toBe(1);
  expect(time.now() - started).toBeLessThan(REVIEW_TIMEOUT_MS);
  expect(await reviewEvents(database, "t6")).toHaveLength(1);
});

test("afterTask reviews a long task once, and a second pass forks nothing", async () => {
  const root = seeded();
  const database = await openDatabase();
  await addTask(database, "t4", reads(12));
  const fresh = join(root, "skills/lesson/SKILL.md");
  // The fork writes the file when it is launched, as pi's own write tool would.
  const script = scripted([toolUse(1, "write", fresh), done("Saved one lesson.")]);
  const startExecutor: ReviewDeps["startExecutor"] = (kind, params) => {
    put(root, "skills/lesson/SKILL.md", skill("Check twice."));
    return script.startExecutor(kind, params);
  };
  const loop = createSkillLoop({ database, root, review: { startExecutor, ...clock() } });

  await loop.afterTask("t4");
  expect(readFileSync(join(root, "skills/lesson/SKILL.md"), "utf8")).toContain("Check twice.");
  expect(JSON.parse((await reviewEvents(database, "t4"))[0]!.payload).text).toBe("Saved one lesson.");

  // A second pass finds the review done: no second fork.
  await loop.afterTask("t4");
  expect(script.seen.starts).toHaveLength(1);
});

test("afterTask with nothing to save records the review and runs nothing else", async () => {
  const root = seeded();
  const database = await openDatabase();
  await addTask(database, "t5", reads(12));
  const { startExecutor } = scripted([done("Nothing to save")]);
  const loop = createSkillLoop({ database, root, review: { startExecutor, ...clock() } });

  await loop.afterTask("t5");
  expect(JSON.parse((await reviewEvents(database, "t5"))[0]!.payload).text).toBe("Nothing to save");
});
