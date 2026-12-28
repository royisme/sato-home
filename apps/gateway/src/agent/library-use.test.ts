// Purpose: k-libuse-1's library use records against a real sqlite and a real run directory: the migration and the
// one-time backfill, every op and by source (tasks through the backfill, brain turns, memory tools, skill
// reviews, seeds), the changed-outside check, G0's reuse count without host:seed, the library_facts table and
// its 120-row cap, the dream's [library] block with its index audit facts and 2000-character cap, and the skill
// review's 1200-character block. No test calls a model or the network.

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ToolCall } from "@earendil-works/pi-ai";
import { createRegistry, type ConversationId } from "@earendil-works/pi-durable";
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { createToolRuntime } from "../controller/tool-runtime";
import { isControllerTool } from "../controller/tool-list";
import { createThreads } from "../coordinator/threads";
import { openDb } from "../db/open";
import type { TaskEvent } from "../executor/types";
import { dreamInput } from "../ops/dream-turn";
import { snapshotName } from "./dream-persona";
import {
  auditFacts, backfillLibraryUse, capLines, createLibraryRecorder, entryFacts, LIBRARY_FACTS_DESCRIPTION, libraryBlock,
  libraryFacts, libraryOnDisk, recordLibraryUse, reuseCount, reviewLibraryBlock, trackedPath, type LibraryUse,
} from "./library-use";
import type { MemoryActions } from "./memory";
import { createMemoryTools } from "./memory-tools";
import { REVIEW_PROMPT, runSkillReview, type ReviewDeps } from "./skill-review";

const NOW = Date.UTC(2026, 11, 26, 12);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ZONE = "UTC";

const dirs: string[] = [];
const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const runDirOf = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "libuse-")));
  dirs.push(dir);
  return dir;
};
const put = (root: string, path: string, text = "x", mtime?: number) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
  if (mtime !== undefined) utimesSync(join(root, path), mtime / 1000, mtime / 1000);
};
const openDatabase = async (): Promise<SqliteDatabase> => {
  const opened = await openDb(":memory:");
  closers.push(() => opened.close());
  return opened.database;
};
const addTask = (database: SqliteDatabase, id: string, state: string, worktree: string) => database.run(
  `INSERT INTO ha_tasks (id, project, request_key, objective, constraints, acceptance, state, executor, session_id, worktree_path, created_at)
   VALUES (?, 'p', ?, 'o', '[]', '[]', ?, 'pi', 'sess-1', ?, 0)`,
  id, `key-${id}`, state, worktree,
);
const addEvent = (database: SqliteDatabase, task: string, seq: number, kind: string, payload: unknown, at: number) => database.run(
  "INSERT INTO ha_task_events (task, seq, kind, payload, created_at) VALUES (?, ?, ?, ?, ?)",
  task, seq, kind, typeof payload === "string" ? payload : JSON.stringify(payload), at,
);
const uses = (database: SqliteDatabase) => database.all<Omit<LibraryUse, "at">>("SELECT path, op, by FROM ha_library_use ORDER BY id");
const record = (database: SqliteDatabase, at: number, path: string, op: LibraryUse["op"], by: string) =>
  recordLibraryUse(database, { at, path, op, by });

test("migration 39 makes ha_library_use, whose op takes only read, write, run and remove", async () => {
  const database = await openDatabase();
  await record(database, 1, "features/a", "run", "task:t");
  expect(await uses(database)).toEqual([{ path: "features/a", op: "run", by: "task:t" }]);
  await expect(database.run("INSERT INTO ha_library_use (at, path, op, by) VALUES (1, 'x', 'delete', 'y')")).rejects.toThrow();
  // A broken database loses the row and never throws to the caller (E3).
  await recordLibraryUse({ run: async () => { throw new Error("locked"); } } as unknown as SqliteDatabase, { at: 1, path: "p", op: "read", by: "b" });
});

test("the backfill reads tool_use and run_feature rows of the task log once; bash, outside paths and .git add nothing", async () => {
  const runDir = runDirOf();
  const database = await openDatabase();
  await addTask(database, "b1", "completed", join(runDir, "workspace"));
  const events: [string, unknown][] = [
    ["tool_use", { type: "tool_use", id: "1", tool: "read", input: { path: join(runDir, "skill-lib/skills/canary/SKILL.md") } }],
    ["tool_use", { type: "tool_use", id: "2", tool: "Write", input: { file_path: "notes/plan.md" } }],
    ["tool_use", { type: "tool_use", id: "3", tool: "edit", input: { path: join(runDir, "persona/memory/x.md") } }],
    ["tool_use", { type: "tool_use", id: "4", tool: "bash", input: { command: `cat ${runDir}/features/a/run` } }],
    ["tool_use", { type: "tool_use", id: "5", tool: "read", input: { path: "/etc/hosts" } }],
    ["tool_use", { type: "tool_use", id: "6", tool: "write", input: { path: join(runDir, "skill-lib/.git/config") } }],
    ["host_call", { type: "host_call", requestId: "r", tool: "run_feature", input: { name: "weather", args: [] } }],
    ["tool_use", "{not json"],
  ];
  for (const [index, [kind, payload]] of events.entries()) await addEvent(database, "b1", index + 1, kind, payload, 10 + index);
  const stages: string[] = [];
  expect(await backfillLibraryUse(database, runDir, (stage) => { stages.push(stage); })).toBe(4);
  expect(await database.all("SELECT at, path, op, by FROM ha_library_use ORDER BY id")).toEqual([
    { at: 10, path: "skill-lib/skills/canary/SKILL.md", op: "read", by: "task:b1" },
    { at: 11, path: "workspace/notes/plan.md", op: "write", by: "task:b1" },
    { at: 12, path: "home/memory/x.md", op: "write", by: "task:b1" },
    { at: 16, path: "features/weather", op: "run", by: "task:b1" },
  ]);
  expect(stages).toEqual(["library_backfill"]);
  expect(await backfillLibraryUse(database, runDir)).toBe(0);
  expect(await uses(database)).toHaveLength(4);
  const failed: string[] = [];
  const broken = { transaction: async () => { throw new Error("locked"); } } as unknown as SqliteDatabase;
  expect(await backfillLibraryUse(broken, runDir, (stage) => { failed.push(stage); })).toBe(0);
  expect(failed).toEqual(["library_backfill_failed"]);
});

test("trackedPath names the six areas relative to the run directory and nothing else", () => {
  const runDir = runDirOf();
  expect(trackedPath(runDir, runDir, "skill-lib/tool-notes/git.md")).toBe("skill-lib/tool-notes/git.md");
  expect(trackedPath(runDir, join(runDir, "workspace"), "tools/fetch.sh")).toBe("workspace/tools/fetch.sh");
  expect(trackedPath(runDir, runDir, "home/OPEN.md")).toBe("home/OPEN.md");
  expect(trackedPath(runDir, runDir, "home/threads/a.md")).toBeUndefined();
  expect(trackedPath(runDir, runDir, "workspace/scratch.txt")).toBeUndefined();
  expect(trackedPath(runDir, runDir, "../elsewhere/skill-lib/a.md")).toBeUndefined();
});

test("a brain turn's read and write of a library file are rows by turn:<conv>#<seq>; its bash is not read", async () => {
  const runDir = runDirOf();
  const home = realpathSync(mkdtempSync(join(tmpdir(), "libuse-home-")));
  dirs.push(home);
  const database = await openDatabase();
  const runtime = createToolRuntime({
    openQuestions: async () => new Map(), registry: createRegistry(), threads: createThreads(database), rootDeferred: async () => [],
    createTask: () => Promise.reject(new Error("no task in this test")),
    brain: { root: runDir, executor: { sandbox: "off", hardStops: [] }, home, database },
  });
  const turn = await runtime.forTurn("telegram", 7);
  const call = (name: string, args: ToolCall["arguments"]) => turn.run({ type: "toolCall", id: "c", name, arguments: args }, 1);
  const note = join(runDir, "home/memory/topic.md");
  mkdirSync(dirname(note), { recursive: true });
  expect((await call("write", { path: note, content: "a fact\n" })).isError).toBe(false);
  expect((await call("read", { path: note })).isError).toBe(false);
  await call("bash", { command: `cat ${note}` });
  expect((await call("read", { path: join(runDir, "home/memory/missing.md") })).isError).toBe(true);
  expect(await uses(database)).toEqual([
    { path: "home/memory/topic.md", op: "write", by: "turn:telegram#7" },
    { path: "home/memory/topic.md", op: "read", by: "turn:telegram#7" },
  ]);
});

test("the memory tools record append and edit as writes, a removal as remove, a read as read; library_facts is a brain tool", async () => {
  const runDir = runDirOf();
  const database = await openDatabase();
  const recorder = createLibraryRecorder({ database, runDir, timeZone: ZONE, convOf: (id) => (id === 5 ? "telegram" : undefined), now: () => NOW });
  const memory: MemoryActions = {
    append: () => ({ saved: true, file: "2026-12-26.md" }),
    edit: async (edit) => ({ saved: true, file: edit.file, op: edit.new_text === undefined ? "remove" : "write", chars: 1, cap: 8000, version: "v" }),
    search: async () => [],
    read: () => ({ read: true, file: "2026-12-26.md", text: "t", truncated: false }),
  };
  const tools = createMemoryTools(() => memory, () => recorder);
  const api = { callId: "12:3", conversationId: 5 as ConversationId } as never;
  const named = (name: string) => tools.find((tool) => tool.name === name)!;
  await named("memory_append").execute({ text: "n" } as never, api, {} as never);
  await named("memory_edit").execute({ file: "OPEN.md", new_text: "x" } as never, api, {} as never);
  await named("memory_edit").execute({ file: "memory/old.md" } as never, api, {} as never);
  await named("memory_edit").execute({ file: "threads/a.md", new_text: "x" } as never, api, {} as never);
  await named("memory_read").execute({ file: "2026-12-26.md" } as never, { conversationId: 9 as ConversationId } as never, {} as never);
  await Bun.sleep(20);
  expect(await uses(database)).toEqual([
    { path: "home/memory/2026-12-26.md", op: "write", by: "turn:telegram#12" },
    { path: "home/OPEN.md", op: "write", by: "turn:telegram#12" },
    { path: "home/memory/old.md", op: "remove", by: "turn:telegram#12" },
    { path: "home/memory/2026-12-26.md", op: "read", by: "turn:9" },
  ]);
  const facts = await named("library_facts").execute({ area: "memory" } as never, api, {} as never) as { output: { text: string }[] };
  expect(facts.output[0]!.text).toStartWith("Library use, last 30 days, 3 entries:");
  expect(named("library_facts").description).toBe(LIBRARY_FACTS_DESCRIPTION);
  expect(LIBRARY_FACTS_DESCRIPTION).toContain("shell commands are not counted");
  expect(isControllerTool("library_facts", "telegram")).toBe(true);
});

test("a historical seed write is a row by host:seed, and G0's reuse count leaves it out", async () => {
  const database = await openDatabase();
  // r-skillseed-2 removed the seed writer; the rows it wrote before stay, and G0 must still leave them out.
  const seededAt = 1_000;
  await recordLibraryUse(database, { at: seededAt, path: "skill-lib/skills/example/SKILL.md", op: "write", by: "host:seed" });
  expect(await uses(database)).toEqual([{ path: "skill-lib/skills/example/SKILL.md", op: "write", by: "host:seed" }]);
  await record(database, seededAt + 1, "skill-lib/skills/example/SKILL.md", "read", "task:a");
  expect(await reuseCount(database)).toBe(0);
  // A task's own write read again by the same task is not reuse; read by another task or turn it is.
  await record(database, 10, "features/w/run", "write", "task:a");
  await record(database, 11, "features/w/run", "read", "task:a");
  expect(await reuseCount(database)).toBe(0);
  await record(database, 12, "features/w", "run", "turn:self#4");
  await record(database, 20, "workspace/notes/n.md", "write", "turn:telegram#1");
  await record(database, 21, "workspace/notes/n.md", "read", "task:b");
  expect(await reuseCount(database)).toBe(2);
});

test("library_facts: sorted by path, outcomes live from ha_tasks.state, changed outside from mtime, 120 rows and a cut line", async () => {
  const runDir = runDirOf();
  const database = await openDatabase();
  for (let n = 0; n < 130; n += 1) put(runDir, `workspace/tools/tool-${String(n).padStart(3, "0")}.sh`);
  put(runDir, "skill-lib/skills/b/SKILL.md", "b", NOW - HOUR);
  put(runDir, "skill-lib/skills/a/SKILL.md", "a", NOW - 3 * HOUR);
  await addTask(database, "t1", "completed", runDir);
  await addTask(database, "t2", "failed", runDir);
  await record(database, NOW - 2 * HOUR, "skill-lib/skills/b/SKILL.md", "write", "task:t1");
  await record(database, NOW - 2 * HOUR, "skill-lib/skills/a/SKILL.md", "write", "review:t1");
  await record(database, NOW - 90 * DAY, "skill-lib/skills/a/SKILL.md", "read", "task:t1");
  for (const task of ["t1", "t2"]) await record(database, NOW - HOUR, "skill-lib/skills/a/SKILL.md", "read", `task:${task}`);
  const table = (await libraryFacts(database, runDir, { area: "skills" }, NOW, ZONE)).split("\n");
  expect(table).toEqual([
    "Library use, last 30 days, 2 entries:",
    "path | reads (tasks) | writes | runs | completed/failed/cancelled | last read | last write (by) | changed outside",
    "skill-lib/skills/a/SKILL.md | 2 (2) | 1 | 0 | 1/1/0 | 2026-12-26 11:00 | 2026-12-26 10:00 (review:t1) | no",
    "skill-lib/skills/b/SKILL.md | 0 (0) | 1 | 0 | 0/0/0 | - | 2026-12-26 10:00 (task:t1) | yes",
  ]);
  await database.run("UPDATE ha_tasks SET state = 'cancelled' WHERE id = 't2'");
  expect(await libraryFacts(database, runDir, { path: "skill-lib/skills/a/", days: 365 }, NOW, ZONE)).toContain("| 3 (2) | 1 | 0 | 1/0/1 |");
  const all = (await libraryFacts(database, runDir, {}, NOW, ZONE)).split("\n");
  expect(all).toHaveLength(2 + 120 + 1);
  expect(all.at(-1)).toBe("12 more rows left out; give area or path to see them.");
  const paths = all.slice(2, -1).map((line) => line.split(" | ")[0]!);
  expect(paths).toEqual([...paths].sort());
  expect(await libraryFacts(database, runDir, { path: "features" }, NOW, ZONE)).toBe("No library file matches (last 30 days).");
  expect((await entryFacts(database, runDir, 30, NOW)).find((fact) => fact.key === "workspace/tools/tool-000.sh")?.changedOutside).toBe("-");
});

test("the index audit: unnamed memory files, [[links]] across skill-lib and features, caps, a stale INDEX.md, 14-day unchanged lines", () => {
  const runDir = runDirOf();
  put(runDir, "home/MEMORY.md", `See [[canary]], [[weather]], [[ghost]], [[named]] and memory/listed.md.\n${"m".repeat(4100)}\n`);
  put(runDir, "home/OPEN.md", "keep one\nnew line\nkeep two\n");
  put(runDir, "home/memory/named.md");
  put(runDir, "home/memory/listed.md");
  put(runDir, "home/memory/orphan.md");
  put(runDir, "home/memory/2026-12-20.md");
  put(runDir, "home/memory/INDEX.md", "index", NOW - 40 * DAY);
  put(runDir, "skill-lib/skills/canary/SKILL.md");
  put(runDir, "features/weather/run");
  put(runDir, "workspace/tools/a.sh");
  const facts = auditFacts(runDir, libraryOnDisk(runDir), NOW);
  expect(facts).toEqual([
    "Memory files not named in MEMORY.md: memory/orphan.md.",
    "[[links]] in MEMORY.md with no home/memory/ file: [[canary]] -> skill-lib/skills/canary/SKILL.md; [[ghost]] -> not found; [[weather]] -> features/weather.",
    `Over their cap in characters: home/MEMORY.md 4173 of 4096.`,
    "memory/INDEX.md is older than 4 files in memory/.",
    "workspace/tools/: 1 files.",
  ]);
  // A snapshot younger than 14 days says nothing; one older names the lines still the same.
  put(runDir, `persona-snapshots/${snapshotName(NOW - 3 * DAY)}/OPEN.md`, "new line\n");
  expect(auditFacts(runDir, libraryOnDisk(runDir), NOW).some((line) => line.startsWith("OPEN.md lines"))).toBe(false);
  const old = snapshotName(NOW - 20 * DAY);
  put(runDir, `persona-snapshots/${old}/OPEN.md`, "keep one\nkeep two\nold\n");
  expect(auditFacts(runDir, libraryOnDisk(runDir), NOW).at(-1)).toBe(`OPEN.md lines 1, 3 are the same as in snapshot ${old} (14+ days old).`);
});

test("the dream's [library] block: counts, writes since the last dream, unread entries, audit, never over 2000 characters", async () => {
  const runDir = runDirOf();
  const database = await openDatabase();
  for (let n = 0; n < 300; n += 1) put(runDir, `workspace/notes/note-${String(n).padStart(3, "0")}.md`);
  put(runDir, "skill-lib/skills/canary/SKILL.md");
  await record(database, NOW - 2 * DAY, "skill-lib/skills/canary/SKILL.md", "write", "task:a");
  await record(database, NOW - HOUR, "skill-lib/skills/canary/SKILL.md", "write", "task:b");
  await record(database, NOW - 36 * HOUR, "skill-lib/skills/canary/SKILL.md", "read", "task:c");
  const block = await libraryBlock(database, runDir, { now: NOW, since: NOW - DAY, timeZone: ZONE });
  expect(block.length).toBeLessThanOrEqual(2000);
  const lines = block.split("\n");
  expect(lines[0]).toBe("[library] Files: skills 1, tool-notes 0, features 0, memory 0, workspace-tools 0, workspace-notes 300. Reads and runs in the last 30 days: 1. Entries written and then read or run by another task or turn (host:seed excluded): 1.");
  expect(lines.slice(1, 3)).toEqual(["Written since the last dream:", "- skill-lib/skills/canary/SKILL.md by task:b 2026-12-26 11:00"]);
  expect(lines[3]).toBe("No read or run in 30 days:");
  expect(lines[4]).toBe("- workspace/notes/note-000.md");
  expect(lines.some((line) => /^\d+ more; library_facts lists them$/.test(line))).toBe(true);
  expect(lines.slice(-2)).toEqual(["Index audit:", "workspace/tools/: 0 files."]);
  expect(capLines(["a".repeat(10), "b".repeat(10), "c".repeat(10)], 50)).toBe(`${"a".repeat(10)}\n2 more; library_facts lists them`);
});

test("dreamInput puts the [library] block before the blocks of lines", () => {
  const dir = runDirOf();
  mkdirSync(join(dir, "memory"));
  const text = dreamInput(NOW, ZONE, dir, {}, [], [{ seq: 1, at: NOW, conv: "telegram", kind: "owner_said", text: "hi" }], (conv) => conv, "[library] Files: none.");
  const lines = text.split("\n");
  expect(lines.indexOf("[library] Files: none.")).toBeGreaterThan(0);
  expect(lines.indexOf("[library] Files: none.")).toBeLessThan(lines.findIndex((line) => line.startsWith("Since the last dream, in the journal")));
  expect(dreamInput(NOW, ZONE, dir, {}, [], [], (conv) => conv)).not.toContain("[library]");
});

test("a skill review's prompt names the library files its task read, and its writes are rows by review:<task id>", async () => {
  const runDir = runDirOf();
  const root = join(runDir, "skill-lib");
  put(runDir, "skill-lib/skills/canary/SKILL.md");
  const database = await openDatabase();
  await addTask(database, "t1", "completed", join(runDir, "workspace"));
  await addTask(database, "t0", "failed", join(runDir, "workspace"));
  await record(database, NOW - 2 * HOUR, "skill-lib/skills/canary/SKILL.md", "read", "task:t1");
  await record(database, NOW - HOUR, "skill-lib/skills/canary/SKILL.md", "read", "task:t0");
  const prompts: string[] = [];
  const events: TaskEvent[] = [
    { type: "tool_use", id: "u1", tool: "write", input: { path: join(root, "skills/fresh/SKILL.md") } },
    { type: "tool_use", id: "u2", tool: "read", input: { path: join(root, "skills/canary/SKILL.md") } },
    { type: "result", ok: true, text: "Saved.", costUsd: 0 },
  ];
  const startExecutor: ReviewDeps["startExecutor"] = (_kind, params) => {
    prompts.push((params as unknown as { prompt: string }).prompt);
    return {
      sessionId: undefined,
      events: (async function* () { yield* events; })(),
      steer: async () => {}, answer: () => {}, cancel: async () => {},
    };
  };
  await runSkillReview({ db: database, root, startExecutor, now: () => NOW, sleep: () => new Promise(() => {}) }, "t1");
  const block = "Files of the library this task read (the host's records over 365 days; shell reads are not counted):\n- skill-lib/skills/canary/SKILL.md: read by 2 tasks (1 completed, 1 failed, 0 cancelled); last write none recorded";
  expect(prompts).toEqual([REVIEW_PROMPT(root, 0, 0, block)]);
  expect(prompts[0]).toEndWith(`Nothing to save.\n\n${block}`);
  expect((await uses(database)).at(-1)).toEqual({ path: "skill-lib/skills/fresh/SKILL.md", op: "write", by: "review:t1" });
  expect((await uses(database)).filter((row) => row.by === "review:t1")).toHaveLength(1);
  for (let n = 0; n < 60; n += 1) await record(database, NOW - HOUR, `skill-lib/skills/s${String(n).padStart(2, "0")}/SKILL.md`, "read", "task:t1");
  const capped = await reviewLibraryBlock(database, runDir, "t1", NOW, ZONE);
  expect(capped.length).toBeLessThanOrEqual(1200);
  expect(capped).toMatch(/\n\d+ more; library_facts lists them$/);
  expect(await reviewLibraryBlock(database, runDir, "nobody", NOW, ZONE)).toBe("");
});

test("a feature folder's files keep its newest read and write whatever their path order, in the table and the dream block", async () => {
  const runDir = runDirOf();
  const database = await openDatabase();
  put(runDir, "features/weather/a.ts", "a", NOW);
  put(runDir, "features/weather/b.ts", "b", NOW);
  await record(database, NOW - HOUR, "features/weather/a.ts", "write", "task:late");
  await record(database, NOW - 2 * HOUR, "features/weather/b.ts", "write", "task:early");
  await record(database, NOW - 30 * 60_000, "features/weather/a.ts", "read", "task:x");
  await record(database, NOW - 90 * 60_000, "features/weather/b.ts", "read", "task:y");
  const [fact] = await entryFacts(database, runDir, 30, NOW);
  expect(fact).toMatchObject({ key: "features/weather", lastRead: NOW - 30 * 60_000, lastWrite: { at: NOW - HOUR, by: "task:late" }, writes: 2, reads: 2 });
  const block = await libraryBlock(database, runDir, { now: NOW, since: NOW - DAY, timeZone: ZONE });
  expect(block.split("\n").slice(1, 3)).toEqual(["Written since the last dream:", "- features/weather by task:late 2026-12-26 11:00"]);
});
