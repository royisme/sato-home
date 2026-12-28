// The SQLite task controller of m2-c: `start`, `view` and `record` against an in-memory database.
// Caller: `bun test`. The launch callback is a fake (m2-e supplies the real launch and executor).

import { expect, test } from "bun:test";
import { config } from "../config";
import type { ExecutorKind } from "../executor";
import type { TaskHandle, TaskLive } from "../executor/types";
import { openDb } from "../db/open";
import { createNotifier } from "../reach/notify";
import { cardText, tasksText } from "../../test/fixtures/channels";
import type { Notification } from "../types";
import { readHistory } from "./history";
import { realpathSync } from "node:fs";
import { SqliteTaskController, type LaunchedTask } from "./tasks";

const ROOT = "/tmp";

/** The controller over a throwaway database, a fake clock and a launch that only records the call. */
const setup = async (executor?: ExecutorKind) => {
  const db = await openDb(":memory:");
  const launched: LaunchedTask[] = [];
  let now = 1_700_000_000_000;
  const controller = new SqliteTaskController({
    database: db.database,
    root: ROOT,
    now: () => now,
    ...(executor === undefined ? {} : { executor }),
    launch: async (task) => {
      launched.push(task);
    },
    // Nothing at finish runs a check (s-done-2); the runner is a guard against a regression that
    // would spawn one.
    run: async () => ({ exitCode: 0, output: "" }),
  });
  const start = (requestKey: string, cwd?: string) =>
    controller.start({
      requestKey,
      ...(cwd === undefined ? {} : { cwd }),
      objective: "fix the failing check",
      constraints: ["no new dependencies"],
      acceptance: ["bun test passes"],
    });
  const row = (taskId: string) =>
    db.database.get<{
      state: string;
      revision: number;
      session_id: string | null;
      in_flight_tool_seq: number | null;
      last_evidence_text: string | null;
      last_evidence_at: number | null;
    }>("SELECT * FROM ha_tasks WHERE id = ?", taskId);
  const events = (taskId: string) =>
    db.database.all<{ seq: number; kind: string; payload: string; late: number }>(
      "SELECT seq, kind, payload, late FROM ha_task_events WHERE task = ? ORDER BY seq",
      taskId,
    );
  const taskCount = async () =>
    (await db.database.get<{ count: number }>("SELECT COUNT(*) AS count FROM ha_tasks"))?.count;
  /** m2-d owns cancel; these tests put the row in `cancel_requested` themselves. */
  const cancelRequested = (taskId: string) =>
    db.database.run("UPDATE ha_tasks SET state = 'cancel_requested' WHERE id = ?", taskId);
  return { db, controller, launched, start, row, events, taskCount, cancelRequested, now: () => now };
};

type Setup = Awaited<ReturnType<typeof setup>>;

const started = async (s: Setup, requestKey = "session-1:call-1") => {
  const result = await s.start(requestKey);
  if ("refused" in result) throw new Error(result.refused);
  return result.taskId;
};

test("the row stores the executor kind the task was created with", async () => {
  const byDefault = await setup();
  const taskId = await started(byDefault);
  expect(
    (await byDefault.db.database.get<{ executor: string }>("SELECT executor FROM ha_tasks WHERE id = ?", taskId))
      ?.executor,
  ).toBe(config.executor.kind);

  // The kind is the row's, so a later config change cannot move this task to another backend.
  const chosen = await setup("pi");
  const other = await started(chosen);
  expect(
    (await chosen.db.database.get<{ executor: string }>("SELECT executor FROM ha_tasks WHERE id = ?", other))
      ?.executor,
  ).toBe("pi");
});

test("a repeated request_key returns the first result and writes one row", async () => {
  const s = await setup();
  const taskId = await started(s);
  const first = await s.start("session-1:call-1");

  // A different wording under the same key: the first result comes back, unchanged.
  expect(
    await s.controller.start({
      requestKey: "session-1:call-1",
      objective: "something else entirely",
      constraints: [],
      acceptance: [],
    }),
  ).toEqual(first);
  expect(await s.taskCount()).toBe(1);
  expect(s.launched).toHaveLength(1);
  expect((await s.row(taskId))?.revision).toBe(1);
});

test("a start while a task is active starts a second task beside it (k-cmd-1)", async () => {
  const s = await setup();
  const taskId = await started(s);

  // A new call id is a new request: several tasks run at once.
  const second = await s.start("session-1:call-2");
  if ("refused" in second) throw new Error(second.refused);
  expect(second.taskId).not.toBe(taskId);
  expect(await s.taskCount()).toBe(2);
  expect(s.launched).toHaveLength(2);
  expect(await s.row(taskId)).toMatchObject({ state: "starting" });
});

test("a cwd outside the agent home is refused with one line naming the home, and starts nothing", async () => {
  const s = await setup();
  expect(await s.start("session-1:call-1", "/")).toEqual({
    refused: `cwd / is outside your run directory ${realpathSync(ROOT)}`,
  });
  expect(await s.taskCount()).toBe(0);
  expect(s.launched).toHaveLength(0);
  expect(await s.controller.view()).toBeUndefined();
});

test("events are persisted with their own seq and the in-flight tool sequence", async () => {
  const s = await setup();
  const taskId = await started(s);

  await s.controller.record(taskId, { type: "progress", text: "reading the tests" });
  await s.controller.record(taskId, { type: "tool_use", id: "tool-1", tool: "Read", input: { file_path: "a.ts" } });
  expect(await s.row(taskId)).toMatchObject({
    in_flight_tool_seq: 3,
    last_evidence_text: "tool Read",
    last_evidence_at: s.now(),
  });

  await s.controller.record(taskId, { type: "tool_result", toolUseId: "tool-1", text: "12 pass, 0 fail" });
  expect(await s.row(taskId)).toMatchObject({ in_flight_tool_seq: null, last_evidence_text: "12 pass, 0 fail" });
  expect((await s.events(taskId)).map((event) => [event.seq, event.kind, event.late])).toEqual([
    [1, "created", 0],
    [2, "progress", 0],
    [3, "tool_use", 0],
    [4, "tool_result", 0],
  ]);
  expect(JSON.parse((await s.events(taskId))[2]!.payload)).toEqual({
    type: "tool_use",
    id: "tool-1",
    tool: "Read",
    input: { file_path: "a.ts" },
  });
});

test("launch, init and result each move the state and bump the revision", async () => {
  const s = await setup();
  const taskId = await started(s);
  expect(await s.row(taskId)).toMatchObject({ state: "starting", revision: 1 });

  await s.controller.record(taskId, { type: "init", sessionId: "session-7" });
  expect(await s.row(taskId)).toMatchObject({
    state: "running",
    revision: 2,
    session_id: "session-7",
    last_evidence_text: "executor session session-7",
  });

  // Evidence changes without a state change, and a steer's expected_revision stays readable.
  await s.controller.record(taskId, { type: "progress", text: "editing" });
  expect(await s.row(taskId)).toMatchObject({ state: "running", revision: 2, last_evidence_text: "editing" });

  await s.controller.record(taskId, { type: "result", ok: true, text: "checks pass", costUsd: 0.01 });
  expect(await s.row(taskId)).toMatchObject({ state: "completed", revision: 3, last_evidence_text: "checks pass" });
});

test("a failed result fails the task; after cancel_requested the same result is cancelled", async () => {
  const s = await setup();
  const failed = await started(s);
  await s.controller.record(failed, { type: "init", sessionId: "session-1" });
  await s.controller.record(failed, { type: "result", ok: false, text: "checks failed", costUsd: 0.01 });
  expect((await s.row(failed))?.state).toBe("failed");

  // m2-d's cancel moves the task; the executor's own failure then confirms the cancel (section 3).
  const cancelled = await started(s, "session-1:call-2");
  await s.controller.record(cancelled, { type: "init", sessionId: "session-2" });
  await s.cancelRequested(cancelled);
  await s.controller.record(cancelled, { type: "result", ok: false, text: "interrupted", costUsd: 0 });

  expect(await s.row(cancelled)).toMatchObject({ state: "cancelled", revision: 3 });
  // The final result is late: the cancel had already been requested when it arrived.
  expect((await s.events(cancelled)).at(-1)).toMatchObject({ kind: "result", late: 1 });
});

test("S4: an event after a terminal state is stored late and changes nothing", async () => {
  const s = await setup();
  const taskId = await started(s);
  await s.controller.record(taskId, { type: "init", sessionId: "session-1" });
  await s.controller.record(taskId, { type: "result", ok: true, text: "checks pass", costUsd: 0.01 });
  // The pair `run-task.ts` drives (s-silent-1): by the time a later event can arrive, the owner
  // has been notified, which is what the row's terminal state promises.
  await s.controller.finish(taskId, { type: "result", ok: true, text: "checks pass", costUsd: 0.01 });
  const before = await s.row(taskId);

  await s.controller.record(taskId, { type: "progress", text: "still talking" });
  await s.controller.record(taskId, { type: "result", ok: false, text: "late failure", costUsd: 0 });

  expect(await s.row(taskId)).toEqual(before);
  const late = (await s.events(taskId)).filter((event) => event.late === 1);
  expect(late.map((event) => [event.kind, JSON.parse(event.payload).text])).toEqual([
    ["progress", "still talking"],
    ["result", "late failure"],
  ]);
});

test("s-silent-1: a terminal or parked row without a notification is a bug record reports", async () => {
  const s = await setup();
  const taskId = await started(s);
  await s.controller.record(taskId, { type: "init", sessionId: "session-1" });
  // The bug the invariant names: a failed result with no finish behind it, so no notification.
  await s.controller.record(taskId, { type: "result", ok: false, text: "the build broke", costUsd: 0 });
  await expect(
    s.controller.record(taskId, { type: "progress", text: "a late event on the failed row" }),
  ).rejects.toThrow("no notification");

  // A parked row is held to the same rule: its bad outcome must have been said.
  const parked = await started(s, "session-1:call-2");
  await s.controller.record(parked, { type: "init", sessionId: "session-2" });
  await s.db.database.run("UPDATE ha_tasks SET state = 'needs_attention' WHERE id = ?", parked);
  await expect(
    s.controller.record(parked, { type: "progress", text: "a late event on the parked row" }),
  ).rejects.toThrow("no notification");
});

test("a progress event after cancel_requested is late and leaves state and evidence alone", async () => {
  const s = await setup();
  const taskId = await started(s);
  await s.controller.record(taskId, { type: "init", sessionId: "session-1" });
  await s.cancelRequested(taskId);
  const before = await s.row(taskId);

  await s.controller.record(taskId, { type: "progress", text: "one more file" });
  expect(await s.row(taskId)).toEqual(before);
  expect((await s.events(taskId)).at(-1)).toMatchObject({ kind: "progress", late: 1 });
});

test("view shows the focused task: the latest that runs, else the latest of all", async () => {
  const s = await setup();
  const first = await started(s);
  await s.controller.record(first, { type: "init", sessionId: "session-1" });
  await s.controller.record(first, { type: "result", ok: true, text: "checks pass", costUsd: 0 });
  expect(await s.controller.view()).toMatchObject({ taskId: first, state: "completed", revision: 3 });

  // A finished task frees the slot; the new one is in focus while the old one stays readable.
  const second = await started(s, "session-1:call-2");
  await s.controller.record(second, { type: "init", sessionId: "session-2" });
  expect(await s.controller.view()).toMatchObject({
    taskId: second,
    state: "running",
    phase: "running",
    revision: 2,
    latestEvidence: "executor session session-2",
    latestEvidenceAt: s.now(),
  });
  expect(await s.controller.view(first)).toMatchObject({ taskId: first, state: "completed" });
  expect(await s.controller.view("t-missing")).toBeUndefined();
});

test("a started task carries the created event as its evidence and no session yet", async () => {
  const s = await setup();
  const result = await s.start("session-1:call-1");
  if ("refused" in result) throw new Error(result.refused);
  expect(result).toEqual({ taskId: result.taskId, state: "starting" });
  expect(await s.controller.view(result.taskId)).toMatchObject({
    state: "starting",
    revision: 1,
    latestEvidence: "started: fix the failing check",
    latestEvidenceAt: s.now(),
  });
  expect(await s.row(result.taskId)).toMatchObject({ session_id: null, in_flight_tool_seq: null });
  expect((await s.events(result.taskId)).map((event) => event.kind)).toEqual(["created"]);
  expect(s.launched[0]).toEqual({
    taskId: result.taskId,
    cwd: realpathSync(ROOT),
    objective: "fix the failing check",
    constraints: ["no new dependencies"],
    acceptance: ["bun test passes"],
  });
});

test("a cancel with the revision the owner read moves the task; an older one is refused", async () => {
  const s = await setup();
  const taskId = await started(s);
  await s.controller.record(taskId, { type: "init", sessionId: "session-1" });
  const revision = (await s.controller.view(taskId))!.revision;
  // A request the task waits on: a refused cancel must not retire it.
  await s.db.database.run(
    `INSERT INTO ha_requests (id, task, kind, task_revision, tool, action_digest, spoken_prompt,
                              status, expires_at, created_at)
     VALUES ('req-1', ?, 'approval', ?, 'Bash', 'digest', 'Allow Bash?', 'pending', ?, ?)`,
    taskId,
    revision,
    s.now() + 60_000,
    s.now(),
  );
  const requestStatus = async () =>
    (await s.db.database.get<{ status: string }>("SELECT status FROM ha_requests WHERE id = 'req-1'"))
      ?.status;

  // An older revision: the task is not the one the owner tapped, and nothing is written.
  const before = await s.row(taskId);
  expect(await s.controller.cancel(taskId, "owner tapped Cancel on Telegram", revision - 1)).toEqual({
    refused: "stale",
  });
  expect(await s.row(taskId)).toEqual(before);
  expect(await requestStatus()).toBe("pending");

  // The revision the owner read: the task is cancelled and the waiting request is retired.
  expect(await s.controller.cancel(taskId, "owner tapped Cancel on Telegram", revision)).toBe(
    "cancel_requested",
  );
  expect(await s.row(taskId)).toMatchObject({ state: "cancel_requested" });
  expect(await requestStatus()).toBe("invalidated");
});

test("a cancel without a revision behaves as before", async () => {
  const s = await setup();
  const taskId = await started(s);
  expect(await s.controller.cancel(taskId, "changed my mind")).toBe("cancel_requested");
  expect(await s.row(taskId)).toMatchObject({ state: "cancel_requested" });
});

test("with a notifier the notification is its row, and a newer result merges into it", async () => {
  const db = await openDb(":memory:");
  const at = 1_700_000_000_000;
  const notifier = createNotifier({
    database: db.database,
    now: () => at,
    quiet: { start: "23:00", end: "08:00", timeZone: "America/Toronto" },
  });
  const announced: Notification[] = [];
  const controller = new SqliteTaskController({
    database: db.database,
    root: ROOT,
    now: () => at,
    launch: async () => {},
    notifier,
    announce: (notification) => {
      announced.push(notification);
    },
  });
  const result = await controller.start({
    requestKey: "session-1:call-1",
    objective: "fix the failing check",
    constraints: [],
    acceptance: [],
  });
  if ("refused" in result) throw new Error(result.refused);

  const first = (await controller.notify(result.taskId, "completed", "the checks passed"))!;
  expect(await notifier.list("pending")).toEqual([
    expect.objectContaining({ id: first.id, priority: 2, status: "pending", text: "the checks passed" }),
  ]);

  // A second result of the same task merges into the row: one row to speak, one contact to start.
  const second = (await controller.notify(result.taskId, "failed", "then the preview died"))!;
  expect(await notifier.list("merged")).toEqual([
    expect.objectContaining({ id: first.id, mergedInto: second.id }),
  ]);
  expect(announced.map((notification) => notification.id)).toEqual([first.id, second.id]);
});

test("a task started by a call whose trigger is a wake row with hop 4 has hop 4, and its completion notification has hop 4 (k-hop-1)", async () => {
  // Purpose: a task keeps the count of the turn that started it — with no +1 — and its end, failure
  // and findings wake a turn at that same count.
  const db = await openDb(":memory:");
  const at = 1_700_000_000_000;
  await db.database.run(
    "INSERT INTO ha_events (seq, at, kind, conv, payload) VALUES (9, ?, 'wake', 'self', ?)",
    at,
    JSON.stringify({ rows: ["note-telegram-9:1"], text: "[wake] the chain", hop: 4 }),
  );
  const notifier = createNotifier({
    database: db.database,
    now: () => at,
    quiet: { start: "23:00", end: "08:00", timeZone: "America/Toronto" },
  });
  const controller = new SqliteTaskController({
    database: db.database,
    root: ROOT,
    now: () => at,
    launch: async () => {},
    notifier,
    announce: () => {},
  });
  const result = await controller.start({
    requestKey: "session-1:call-1",
    objective: "fix the failing check",
    constraints: [],
    acceptance: [],
    command: { conv: "self", id: "9:1" },
  });
  if ("refused" in result) throw new Error(result.refused);
  expect((await db.database.get<{ hop: number }>("SELECT hop FROM ha_tasks WHERE id = ?", result.taskId))?.hop).toBe(4);
  const made = (await controller.notify(result.taskId, "completed", "the checks passed"))!;
  expect((await notifier.get(made.id))?.hop).toBe(4);
  await db.close();
});

// s-prog-5: the title the voice model wrote travels from `start_task` to the row, the history and
// the Telegram card, so a Chinese request shows a Chinese card and not the executor's English objective.
test("a Chinese title is stored on the row and is what the card shows, not the English objective", async () => {
  const s = await setup();
  const objective = "Download the novel 罪案追凶 starting from chapter 1024 onwards";
  const result = await s.controller.start({
    requestKey: "session-1:call-zh",
    objective,
    title: "下载《罪案追凶》1024章起",
    constraints: [],
    acceptance: [],
  });
  if ("refused" in result) throw new Error(result.refused);

  const stored = await s.db.database.get<{ title: string; objective: string; last_evidence_text: string }>(
    "SELECT title, objective, last_evidence_text FROM ha_tasks WHERE id = ?", result.taskId,
  );
  expect(stored).toEqual({
    title: "下载《罪案追凶》1024章起",
    objective,
    last_evidence_text: "started: 下载《罪案追凶》1024章起",
  });

  const history = await readHistory(s.db.database, s.now(), "UTC", ROOT);
  const card = cardText(history.tasks[0]!, s.now(), "en");
  expect(history.tasks[0]?.title).toBe("下载《罪案追凶》1024章起");
  expect(card).toContain("下载《罪案追凶》1024章起");
  expect(card).not.toContain("Download the novel");
  // /tasks (and /status) list the same row's title.
  expect(tasksText(history.tasks, s.now(), "UTC", "en")).toContain("下载《罪案追凶》1024章起");
  expect(tasksText(history.tasks, s.now(), "UTC", "en")).not.toContain("Download the novel");
});

test("an English title is stored and shown as written", async () => {
  const s = await setup();
  const result = await s.controller.start({
    requestKey: "session-1:call-en",
    objective: "Fix the failing login test and keep the diff small",
    title: "Fix the login test",
    constraints: [],
    acceptance: [],
  });
  if ("refused" in result) throw new Error(result.refused);
  const history = await readHistory(s.db.database, s.now(), "UTC", ROOT);
  expect(history.tasks[0]?.title).toBe("Fix the login test");
  expect(cardText(history.tasks[0]!, s.now(), "en")).toContain("Fix the login test");
});

test("without a title the row keeps none and the history falls back to the objective's first line", async () => {
  const s = await setup();
  const result = await s.controller.start({
    requestKey: "session-1:call-none",
    objective: "fix the failing check\nthen run the whole suite\nand report",
    constraints: [],
    acceptance: [],
  });
  if ("refused" in result) throw new Error(result.refused);
  expect(
    (await s.db.database.get<{ title: string | null; last_evidence_text: string }>(
      "SELECT title, last_evidence_text FROM ha_tasks WHERE id = ?", result.taskId,
    )),
  ).toEqual({
    title: null,
    last_evidence_text: "started: fix the failing check\nthen run the whole suite\nand report",
  });
  const history = await readHistory(s.db.database, s.now(), "UTC", ROOT);
  expect(history.tasks[0]?.title).toBe("fix the failing check");
  // The card's second line is the title: one line, never the objective's later lines.
  expect(cardText(history.tasks[0]!, s.now(), "en").split("\n")[1]).toBe("fix the failing check");
});

// s-prog-7: get_task_status must return the same data as the card. The view reads the row plus
// the live handle of one instant, and every number (minutes, class, silence) is computed here in
// code; the test cross-checks the very values cardText prints from the same sources.
test("view's progress is the card's data: title, elapsed, stage with n/total, tool class and minutes, line and silence (s-prog-7)", async () => {
  const db = await openDb(":memory:");
  const start = 1_700_000_000_000;
  let now = start;
  const handles = new Map<string, TaskHandle>();
  const controller = new SqliteTaskController({
    database: db.database,
    root: ROOT,
    now: () => now,
    handles,
    launch: async () => {},
  });
  const result = await controller.start({
    requestKey: "session-1:call-1",
    objective: "Download the novel 罪案追凶 starting from chapter 1024 onwards",
    title: "下载《罪案追凶》",
    constraints: [],
    acceptance: [],
  });
  if ("refused" in result) throw new Error(result.refused);
  await controller.record(result.taskId, { type: "init", sessionId: "session-1" });
  // 23 minutes in: a bash call has run 4 minutes, output last moved 6 minutes ago, stage 12/40.
  now = start + 23 * 60_000;
  const live: TaskLive = {
    tools: [{ id: "tool-1", kind: "Bash", startedAt: start + 19 * 60_000 }],
    line: "chapter 12 saved",
    moves: 5,
    movedAt: start + 17 * 60_000,
    report: "下载章节 (12/40)",
  };
  handles.set(result.taskId, {
    events: (async function* () {})(),
    steer: async () => {},
    cancel: async () => {},
    answer: () => {},
    sessionId: "session-1",
    live,
  });

  const view = await controller.view();
  expect(view?.progress).toEqual({
    title: "下载《罪案追凶》",
    elapsedMin: 23,
    stage: "下载章节 (12/40)",
    tool: { toolClass: "run", min: 4 },
    line: "chapter 12 saved",
    silentMin: 6,
  });

  // The same instant through the card: every value the view reports is on the card, in its words.
  const history = await readHistory(db.database, now, "UTC", ROOT, () => handles.get(result.taskId)?.live);
  const card = cardText(history.tasks[0]!, now, "zh");
  expect(card).toContain("23 分钟");
  expect(card).toContain("下载《罪案追凶》");
  expect(card).toContain("下载章节 (12/40)");
  expect(card).toContain("执行命令");
  expect(card).toContain("chapter 12 saved");
  expect(card).toContain("已有 6 分钟没有新输出");
});
