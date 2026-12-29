// Purpose: k-frictionfacts-1's friction facts against a real sqlite: migration 40, the command head (ordinary and edge
// text), the guard rows from the brain's gate, F1-F9 with provider errors left out, the 1500-character block in its
// fixed order, the F4 note to `self` sent once across restarts, and the `[friction]` block's place in the dream input.
// No test calls a model or the network.

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { brainTools } from "../controller/brain-tools";
import { openDb } from "../db/open";
import { dreamInput } from "../ops/dream-turn";
import { F4_COOLDOWN_MS, FRICTION_CHECK_MS, frictionJobOf } from "../ops/friction-note";
import { createNotifier } from "../reach/notify";
import type { Notification } from "../types";
import {
  commandHead, FRICTION_BLOCK_CAP, frictionBlock, frictionFacts, guardRule, recordGuardDecision,
} from "./friction-facts";

const NOW = Date.UTC(2026, 11, 26, 12);
const MIN = 60_000;
const DAY = 86_400_000;
const ZONE = "UTC";
const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const close of closers.splice(0)) await close(); });

const database = async (): Promise<SqliteDatabase> => {
  const db = await openDb(":memory:");
  closers.push(() => db.close());
  return db.database;
};

const task = (db: SqliteDatabase, id: string, at: number, state = "completed") => db.run(
  `INSERT INTO ha_tasks (id, project, request_key, objective, constraints, acceptance, state, created_at)
   VALUES (?, 'p', ?, 'o', '[]', '[]', ?, ?)`, id, `rk-${id}`, state, at,
);
const seqs = new Map<string, number>();
const event = (db: SqliteDatabase, id: string, at: number, kind: string, payload: Record<string, unknown>) => {
  const seq = (seqs.get(id) ?? 0) + 1;
  seqs.set(id, seq);
  return db.run("INSERT INTO ha_task_events (task, seq, kind, payload, created_at) VALUES (?, ?, ?, ?, ?)",
    id, seq, kind, JSON.stringify({ type: kind, ...payload }), at);
};
const bash = async (db: SqliteDatabase, id: string, at: number, callId: string, command: string, result: Record<string, unknown> = {}) => {
  await event(db, id, at, "tool_use", { id: callId, tool: "bash", input: { command } });
  await event(db, id, at + 1, "tool_result", { toolUseId: callId, text: "out", ...result });
};

test("migration 40 adds ha_guard_events with its decision check and ha_friction_notes keyed by kind and key", async () => {
  const db = await database();
  expect(await db.get("PRAGMA user_version")).toEqual({ user_version: 43 });
  await db.run("INSERT INTO ha_guard_events (at, source, decision, rule, head) VALUES (1, 'brain', 'deny', 'r', 'h')");
  await expect(db.run("INSERT INTO ha_guard_events (at, source, decision, rule, head) VALUES (1, 'brain', 'allow', 'r', 'h')")).rejects.toThrow();
  await db.run("INSERT INTO ha_friction_notes (kind, key, first_at, last_at) VALUES ('f4', 'curl -s', 1, 1)");
  await expect(db.run("INSERT INTO ha_friction_notes (kind, key, first_at, last_at) VALUES ('f4', 'curl -s', 2, 2)")).rejects.toThrow();
  expect(await db.get("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'ha_guard_events_at'")).toEqual({ name: "ha_guard_events_at" });
});

test("commandHead keeps ordinary heads and drops a leading cd, assignments, paths, URLs, quotes and long runs", () => {
  // Ordinary text comes back as its first two words (D14).
  expect(commandHead("git status")).toBe("git status");
  expect(commandHead("python3 - <<'EOF'\nprint('你好')\nEOF")).toBe("python3 -");
  expect(commandHead("command -v jq")).toBe("command -v");
  expect(commandHead("curl -s https://example.com/a?b=1")).toBe("curl -s");
  expect(commandHead("ls")).toBe("ls");
  expect(commandHead("echo 你好 世界")).toBe("echo");
  expect(commandHead("bun test a.test.ts")).toBe("bun test");
  expect(commandHead("node build.js 42")).toBe("node build.js");
  // A leading cd (with && or ;), repeated, is dropped; a later one is not.
  expect(commandHead("cd /tmp/x && cd sub; curl -s url")).toBe("curl -s");
  expect(commandHead('cd "a b" && npm run build')).toBe("npm run");
  expect(commandHead("ls && cd /tmp")).toBe("ls");
  // A program's path becomes its base name; a path, URL, quote or --key=value is never the second word.
  expect(commandHead("/usr/bin/python3 /srv/app/secret.py")).toBe("python3");
  expect(commandHead("curl https://example.com/token")).toBe("curl");
  expect(commandHead('grep "password" file')).toBe("grep");
  expect(commandHead("tool --key=sk-abcdef")).toBe("tool");
  // An assignment's value (perhaps a key) never becomes a head.
  expect(commandHead("API_KEY=sk-live-0123456789 node run.js")).toBe("node run.js");
  // Operators end the command; a program name that is not plain gives no head.
  expect(commandHead("cat a.txt|wc -l")).toBe("cat a.txt");
  expect(commandHead("ps aux>out")).toBe("ps aux");
  expect(commandHead("$(whoami)")).toBe("");
  expect(commandHead("'quoted' arg")).toBe("");
  expect(commandHead("")).toBe("");
  expect(commandHead("x a0123456789abcdef0123456789abcdef")).toBe("x");
});

test("guardRule keeps an ordinary reason and replaces paths and digits", () => {
  expect(guardRule("launchd belongs to the owner")).toBe("launchd belongs to the owner");
  expect(guardRule("secrets: pi's key file")).toBe("secrets: pi's key file");
  expect(guardRule("Write: /srv/app/.ssh/id outside the run directory")).toBe("Write: <path> outside the run directory");
  expect(guardRule("the command is too long to check: 9001 characters")).toBe("the command is too long to check: N characters");
  expect(guardRule("x".repeat(200))).toHaveLength(80);
});

test("recordGuardDecision stores the head, never the command, and a failing database never throws", async () => {
  const db = await database();
  await recordGuardDecision(db, { at: NOW, source: "executor", decision: "deny", reason: "launchd belongs to the owner", tool: "Bash", input: { command: "launchctl list SECRET_VALUE" }, task: "t1" });
  await recordGuardDecision(db, { at: NOW, source: "executor", decision: "ask", reason: "Write: /a/b outside", tool: "Write", input: { file_path: "/a/b" }, task: "t1" });
  expect(await db.all("SELECT source, decision, rule, head, task FROM ha_guard_events ORDER BY id")).toEqual([
    { source: "executor", decision: "deny", rule: "launchd belongs to the owner", head: "launchctl list", task: "t1" },
    { source: "executor", decision: "ask", rule: "Write: <path> outside", head: "Write", task: "t1" },
  ]);
  const broken = { run: async () => { throw new Error("disk gone"); } } as unknown as SqliteDatabase; // boundary: a fake whose write fails
  await recordGuardDecision(broken, { at: NOW, source: "brain", decision: "deny", reason: "r", tool: "Bash", input: { command: "ls" } });
});

test("the brain's gate records its denial as a guard row and returns the same refusal", async () => {
  const db = await database();
  const root = mkdtempSync(join(tmpdir(), "friction-brain-"));
  closers.push(() => rmSync(root, { recursive: true, force: true }));
  const [, , , shell] = brainTools({ root, home: root, executor: { sandbox: "off", hardStops: [{ pattern: "touch", decision: "deny" }] }, database: db });
  // The denial returns before the tool's api or context is read.
  const result = await shell!.execute({ command: "touch forbidden.txt" }, {} as never, {} as never);
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result.output)).toContain("the owner refused this command");
  expect(await db.all("SELECT source, decision, rule, head, task FROM ha_guard_events")).toEqual([
    { source: "brain", decision: "deny", rule: "Bash: the owner refused this command (owner)", head: "touch forbidden.txt", task: null },
  ]);
});

const seed = async (db: SqliteDatabase) => {
  const at = NOW - DAY;
  for (const id of ["ta", "tb", "tc"]) await task(db, id, at);
  // F1: two bash errors of one head, one Read error; F9: one slow call.
  await bash(db, "ta", at + 1, "a1", "cd /w && python3 - <<EOF", { isError: true });
  await bash(db, "tb", at + 1, "b1", "python3 - <<EOF", { isError: true, durationMs: 45_000 });
  await event(db, "tc", at + 1, "tool_use", { id: "c1", tool: "read", input: { path: "x" } });
  await event(db, "tc", at + 2, "tool_result", { toolUseId: "c1", text: "no", isError: true });
  await bash(db, "tc", at + 3, "c2", "python3 -c 1", { isError: false, durationMs: 100 });
  await bash(db, "tc", at + 5, "c3", "python3 - x");
  // F3: one identical read twice in task tc (key order differs).
  await event(db, "tc", at + 6, "tool_use", { id: "c4", tool: "grep", input: { a: 1, b: 2 } });
  await event(db, "tc", at + 7, "tool_use", { id: "c5", tool: "grep", input: { b: 2, a: 1 } });
  // F6, F7.
  await event(db, "ta", at + 8, "steer", { text: "faster", mode: "append", result: "received" });
  await event(db, "tb", at + 9, "approval_request", { requestId: "r1", tool: "Bash", input: { command: "gh pr list" } });
  // F2.
  await recordGuardDecision(db, { at, source: "executor", decision: "ask", reason: "the GitHub CLI acts as the owner", tool: "Bash", input: { command: "gh pr list" }, task: "tb" });
  // F5: a task of 50 calls, and a task of 20 minutes.
  await task(db, "tlong", at, "failed");
  for (let index = 0; index < 50; index += 1) await event(db, "tlong", at + index, "tool_use", { id: `l${index}`, tool: "read", input: { path: `f${index}` } });
  await task(db, "tslow", at, "cancelled");
  await event(db, "tslow", at + 20 * MIN, "progress", { text: "still" });
  // Provider failures are not friction: a turn_failed 429 and a failed task result.
  await db.run("INSERT INTO ha_events (conv, kind, payload, at) VALUES ('telegram', 'turn_failed', ?, ?)", JSON.stringify({ message: "429 Too Many Requests" }), at);
  await event(db, "ta", at + 10, "result", { ok: false, text: "ECONNREFUSED provider 500", costUsd: 0 });
  // Outside the window: left out.
  await bash(db, "ta", NOW - 30 * DAY, "old", "rare -x", { isError: true });
};

test("frictionFacts counts F1-F9 in a fixed order and leaves provider errors and old rows out", async () => {
  const db = await database();
  await seed(db);
  const rows = await frictionFacts(db, { now: NOW, days: 14 });
  expect(rows.map((row) => row.text)).toEqual([
    'F1 tool error: bash "python3 -" x2 (tasks: ta, tb)',
    "F1 tool error: read x1 (tasks: tc)",
    'F2 guard ask: "gh pr" by rule "the GitHub CLI acts as the owner" x1 (tasks: tb)',
    "F3 identical call repeated within a task: grep in 1 tasks (tasks: tc)",
    'F4 command head "python3 -" in 3 distinct tasks (tasks: ta, tb, tc)',
    "F5 long task tlong: 50 tool calls, 0 min, state failed",
    "F5 long task tslow: 0 tool calls, 20 min, state cancelled",
    "F6 owner steers: 1 (tasks: ta)",
    "F7 approval requests: 1 (tasks: tb)",
    'F9 slow tool (30 s or more): bash "python3 -" x1, longest 45 s (tasks: tb)',
  ]);
  const text = rows.map((row) => row.text).join("\n");
  expect(text).not.toContain("429");
  expect(text).not.toContain("ECONNREFUSED");
  expect(text).not.toContain("rare");
});

test("frictionBlock is empty with no signal, and caps at 1500 characters with an N more rows tail", async () => {
  const db = await database();
  expect(await frictionBlock(db, { now: NOW, days: 14, timeZone: ZONE })).toBe("");
  await seed(db);
  for (let index = 0; index < 80; index += 1) {
    await recordGuardDecision(db, { at: NOW - DAY, source: "brain", decision: "deny", reason: `rule ${String.fromCharCode(97 + (index % 26))}${index}`, tool: `tool${index}`, input: {} });
  }
  const block = await frictionBlock(db, { now: NOW, days: 14, timeZone: ZONE });
  expect(block.length).toBeLessThanOrEqual(FRICTION_BLOCK_CAP);
  expect(block).toStartWith("[friction] The host's counts over the last 14 days (since 2026-12-12 12:00)");
  expect(block.split("\n").at(-1)).toMatch(/^\d+ more rows$/);
  expect(await frictionBlock(db, { now: NOW, days: 14, timeZone: ZONE })).toBe(block);
});

test("the F4 note goes to self once per head across restarts, and again only after the cooldown", async () => {
  const db = await database();
  await seed(db);
  const announced: Notification[] = [];
  const stages: string[] = [];
  const notifier = createNotifier({ database: db, now: () => NOW, quiet: { start: "23:00", end: "08:00", timeZone: ZONE } });
  const makeJob = () => frictionJobOf({ database: db, notifier, announce: (row) => { announced.push(row); }, onStage: (stage) => { stages.push(stage); } });
  const job = makeJob();
  await job.run(NOW);
  expect(announced.map((row) => [row.taskId, row.kind, row.via])).toEqual([["self:friction:f4:python3 -", "self_input", "wake"]]);
  expect(announced[0]!.text).toBe(
    '[friction] In the last 7 days the command head "python3 -" began bash calls in 3 distinct tasks: ta, tb, tc. A head is a command\'s first two words after a leading cd. The owner did not ask for anything.',
  );
  expect(stages).toEqual(["friction_note"]);
  // The same job reads again only after ten minutes; a restart (a new job) finds the note recorded.
  await job.run(NOW + FRICTION_CHECK_MS);
  await makeJob().run(NOW + 1);
  expect(announced).toHaveLength(1);
  expect(await db.all("SELECT kind, key, first_at, last_at FROM ha_friction_notes")).toEqual([{ kind: "f4", key: "python3 -", first_at: NOW, last_at: NOW }]);
  // After the cooldown, with the head still in three tasks of the week, one more note.
  const later = NOW + F4_COOLDOWN_MS;
  for (const id of ["td", "te", "tf"]) {
    await task(db, id, later - DAY);
    await bash(db, id, later - DAY, `${id}1`, "python3 - <<EOF");
  }
  await makeJob().run(later);
  expect(announced).toHaveLength(2);
  expect(await db.get("SELECT first_at, last_at FROM ha_friction_notes WHERE key = 'python3 -'")).toEqual({ first_at: NOW, last_at: later });
});

test("dreamInput places [friction] right after [library] and before the lines", () => {
  const dir = mkdtempSync(join(tmpdir(), "friction-dream-"));
  closers.push(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "memory"));
  writeFileSync(join(dir, "SOUL.md"), "x\n");
  const journal = [{ seq: 1, at: NOW, conv: "telegram", kind: "owner_said" as const, text: "hi" }];
  const lines = dreamInput(NOW, ZONE, dir, {}, [], journal, (conv) => conv, "[library] Files: none.", "[friction] F6 owner steers: 1").split("\n");
  const library = lines.indexOf("[library] Files: none.");
  expect(lines[library + 1]).toBe("[friction] F6 owner steers: 1");
  expect(lines[library + 2]).toStartWith("Since the last dream, in the journal");
  expect(dreamInput(NOW, ZONE, dir, {}, [], journal, (conv) => conv, "[library] Files: none.")).not.toContain("[friction]");
});
