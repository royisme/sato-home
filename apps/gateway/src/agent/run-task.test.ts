// Driver lifecycle and executor selection against the shared in-memory fixture.
import { expect, test } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { Harness, createRegistry, defineExtension } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { config } from "../config";
import { startExecutor as realStartExecutor } from "../executor";
import { clearOwnerWords, recentOwnerWords, recordOwnerWords } from "../executor/owner-words";
import { createExecTask } from "./exec-task";
import { driveTask, processStartOf } from "./run-task";
import { privateRouteTest } from "../../test/distribution-fixture";
import { PID, START, START_OF_PID, TEN_MINUTES, taskDirOf, until, setup, recordedCost, running, type RequestRow, ROOT } from "./run-task-fixture";

test("init, progress and an ok result end the task completed and remove the handle", async () => {
  const s = await setup();
  const taskId = await s.startedTask();
  const drive = driveTask(s.deps, taskId);

  await until(() => s.started.length === 1);
  s.stream.push({ type: "progress", text: "reading the failing test" });
  s.stream.push({ type: "init", sessionId: "session-1" });
  await until(async () => (await s.taskRow(taskId)).state === "running");
  // The handle is registered while the session lives: steer, cancel and answer reach it.
  expect(s.handles.get(taskId)).toBe(s.stream.handle);
  s.stream.push({ type: "result", ok: true, text: "one test fixed", costUsd: 0.02 });
  await drive;

  expect(await s.taskRow(taskId)).toMatchObject({
    state: "completed",
    session_id: "session-1",
    executor_pid: PID,
    executor_pgid: PID,
    executor_pid_start: START_OF_PID,
  });
  expect(s.handles.has(taskId)).toBe(false);
  expect((await s.events(taskId)).map((event) => event.kind)).toEqual([
    "created",
    "progress",
    "init",
    "result",
  ]);
  // The executor ran in the task's directory, briefed from the row, in the agent home, with no check.
  expect(s.started[0]).toMatchObject({
    cwd: taskDirOf(taskId),
    objective: "fix the failing check",
    constraints: ["no new dependencies"],
    acceptance: ["bun test passes"],
    root: ROOT,
    home: process.env.HOME ?? "",
  });
});

test("the executor sees only the task row's conversation words, dropped when the task ends (s-aud-2, d-ownerwords-1)", async () => {
  clearOwnerWords();
  const s = await setup();
  try {
    recordOwnerWords("thread:a", "fix the login page");
    recordOwnerWords("telegram", "write the readme");
    const taskId = await s.startedTask();
    await s.db.database.run("UPDATE ha_tasks SET conv = ? WHERE id = ?", "thread:a", taskId);
    const drive = driveTask(s.deps, taskId);
    await until(() => s.started.length === 1);
    // The reviewer and brief look up the ring by the task id the executor received.
    const executorTaskId = s.started[0]?.taskId;
    expect(executorTaskId).toBe(taskId);
    const words = recentOwnerWords(executorTaskId ?? "");
    s.stream.push({ type: "init", sessionId: "session-1" });
    s.stream.push({ type: "result", ok: true, text: "done", costUsd: 0 });
    await drive;
    expect(words).toEqual(["fix the login page"]);
    expect(recentOwnerWords(taskId)).toEqual([]);
  } finally {
    clearOwnerWords();
    await s.db.close();
  }
});

test("a failed result ends the task failed", async () => {
  const s = await setup();
  const { taskId, drive } = await running(s);
  s.stream.push({ type: "result", ok: false, text: "the build broke", costUsd: 0 });
  await drive;
  expect(await s.taskRow(taskId)).toMatchObject({ state: "failed" });
  expect(s.handles.has(taskId)).toBe(false);
});

privateRouteTest("a task on a subscription model records 0 USD, never the executor's estimate (s-tg-15)", async () => {
  const s = await setup();
  s.deps.executorModel = () => "magpie/group/deepseek-flash";
  const { taskId, drive } = await running(s);
  s.stream.push({ type: "result", ok: true, text: "done", costUsd: 0.02 });
  await drive;
  expect(await recordedCost(s, taskId)).toBe(0);
});

test("a task on a model with a price keeps the executor's own cost", async () => {
  const s = await setup();
  s.deps.executorModel = () => "openai/gpt-x";
  const { taskId, drive } = await running(s);
  s.stream.push({ type: "result", ok: true, text: "done", costUsd: 0.02 });
  await drive;
  expect(await recordedCost(s, taskId)).toBe(0.02);
});

test("a task that ended with a result cancels its handle exactly once (i36)", async () => {
  const s = await setup();
  const { taskId, drive } = await running(s);
  s.stream.push({ type: "result", ok: true, text: "done", costUsd: 0 });
  await drive;
  expect(await s.taskRow(taskId)).toMatchObject({ state: "completed" });
  expect(s.calls.filter((call) => call === "cancel")).toHaveLength(1);
  expect(s.handles.has(taskId)).toBe(false);
});

test("an event stream that throws still cancels the handle once (i36)", async () => {
  const s = await setup();
  const { taskId, drive } = await running(s);
  s.stream.fail(new Error("the executor died"));
  await drive;
  expect(await s.taskRow(taskId)).toMatchObject({ state: "failed" });
  expect(s.calls.filter((call) => call === "cancel")).toHaveLength(1);
  expect(s.handles.has(taskId)).toBe(false);
});

test("an event stream that throws leaves a failed notification, not a silent failure (s-silent-1)", async () => {
  const s = await setup();
  const { taskId, drive } = await running(s);
  s.stream.fail(new Error("the executor died"));
  await drive;
  expect(await s.taskRow(taskId)).toMatchObject({ state: "failed" });
  const notifications = await s.db.database.all<{ kind: string; payload: string }>(
    "SELECT kind, payload FROM ha_notifications WHERE task = ?",
    taskId,
  );
  expect(notifications).toHaveLength(1);
  expect(notifications[0]).toMatchObject({ kind: "failed" });
  expect(notifications[0]?.payload).toContain("the executor died");
});

test("the owner's cancel then the result: the driver's second cancel is harmless (i36)", async () => {
  const s = await setup();
  const { taskId, drive } = await running(s);
  // `controller.cancel` already cancelled the handle once; the executor still owes its result.
  expect(await s.controller.cancel(taskId, "the owner stopped it")).toBe("cancel_requested");
  s.stream.push({ type: "result", ok: false, text: "interrupted", costUsd: 0 });
  await drive;
  expect(await s.taskRow(taskId)).toMatchObject({ state: "cancelled" });
  // The owner's cancel, then the driver's own after the result: no throw, task still cancelled.
  expect(s.calls.filter((call) => call === "cancel")).toHaveLength(2);
});

test("an approval_request parks the task, keeps the handle, and an allow continues", async () => {
  const s = await setup();
  const { taskId, drive } = await running(s);

  s.stream.push({ type: "approval_request", requestId: "req-1", tool: "Bash", input: { command: "bun test" } });
  await until(async () => (await s.taskRow(taskId)).state === "waiting_user");
  const waiting = await s.taskRow(taskId);
  // The pair is written event first, request second; the executor's promise is untouched until the answer.
  expect((await s.events(taskId)).map((event) => event.kind).at(-1)).toBe("approval_request");
  expect(await s.requestRow("req-1")).toMatchObject({ kind: "approval", status: "pending" });
  expect(s.calls).toEqual([]);
  expect(s.handles.get(taskId)).toBe(s.stream.handle);

  // The digest the row keeps is the one the owner was shown (i42).
  const request = (await s.requestRow("req-1")) as RequestRow;
  expect(await s.controller.answer("req-1", "allow", waiting.revision, request.action_digest, { via: "page" })).toBe("approved");
  expect(await s.taskRow(taskId)).toMatchObject({ state: "running" });
  expect(s.calls).toEqual(["answer req-1 allow"]);

  s.stream.push({ type: "result", ok: true, text: "done", costUsd: 0 });
  await drive;
  expect(await s.taskRow(taskId)).toMatchObject({ state: "completed" });
});

test("the row's stored kind starts the task, not the config's current one", async () => {
  const s = await setup();
  const taskId = await s.startedTask();
  // A task created while the config named another backend keeps its own kind (x-b put pi first).
  await s.db.database.run("UPDATE ha_tasks SET executor = 'claude' WHERE id = ?", taskId);
  expect(config.executor.kind).toBe("pi");

  const drive = driveTask(s.deps, taskId);
  await until(() => s.startedKinds.length === 1);
  expect(s.startedKinds).toEqual(["claude"]);
  s.stream.push({ type: "init", sessionId: "session-1" });
  s.stream.push({ type: "result", ok: true, text: "done", costUsd: 0 });
  await drive;
  expect(await s.taskRow(taskId)).toMatchObject({ state: "completed" });
});

test("an unbuilt executor kind fails the task with a result and a notification, after one retry", async () => {
  const s = await setup();
  const taskId = await s.startedTask();
  await s.db.database.run("UPDATE ha_tasks SET executor = 'codex' WHERE id = ?", taskId);

  // The real selector: `codex` is named but not built (x-c), so the start throws like an unbuilt backend.
  const drive = driveTask({ ...s.deps, startExecutor: realStartExecutor }, taskId);
  // The executor never started: the task waits 30 s and is tried once more (s-quiet-1).
  await s.asleep();
  await s.advance(30_000);
  await drive;

  expect(await s.taskRow(taskId)).toMatchObject({ state: "failed" });
  expect(s.started).toHaveLength(0);
  expect(s.handles.size).toBe(0);
  const notification = await s.db.database.get<{ kind: string; payload: string }>(
    "SELECT kind, payload FROM ha_notifications WHERE task = ?",
    taskId,
  );
  expect(notification?.kind).toBe("failed");
  expect(notification?.payload).toContain("executor codex is not built yet");
});

test("a stored session starts no second executor and leaves the row as it was", async () => {
  const s = await setup();
  const taskId = await s.startedTask();
  await s.db.database.run("UPDATE ha_tasks SET session_id = 'session-0' WHERE id = ?", taskId);

  // The shape of a phase rerun after a kill: the row already knows an executor ran, and recovery
  // owns it, so the rerun writes nothing (d-rerunpark-1).
  await driveTask(s.deps, taskId);

  expect(s.started).toHaveLength(0);
  expect(await s.taskRow(taskId)).toMatchObject({ state: "starting", revision: 1 });
  expect(s.handles.size).toBe(0);
});

// A kill after the first `driveTask` claimed the row but before the executor's init event leaves a
// `starting` row with `timeout_at` set and no session: the rerun must not start a second executor
// behind the message recovery sends for that row (k-startown-1).
test("a claimed row with no session yet starts no second executor and is left as it was", async () => {
  const s = await setup();
  const taskId = await s.startedTask();
  const claimedAt = START + TEN_MINUTES;
  await s.db.database.run("UPDATE ha_tasks SET timeout_at = ? WHERE id = ?", claimedAt, taskId);

  // The shape of a phase rerun after a kill: `timeout_at` says an executor was already started, and
  // recovery owns the row, so the rerun claims nothing and writes nothing.
  await driveTask(s.deps, taskId);

  expect(s.started).toHaveLength(0);
  expect(await s.taskRow(taskId)).toMatchObject({ state: "starting", revision: 1, timeout_at: claimedAt });
  expect(s.handles.size).toBe(0);
});

test("the exec task runs under a real Harness and settles completed", async () => {
  const s = await setup();
  const taskId = await s.startedTask();
  const execTask = createExecTask(s.deps);
  const registry = createRegistry();
  registry.install(defineExtension({ name: "ha-exec", tasks: [execTask] }));
  // The same database as the `ha_*` rows: Pi Durable's tables live beside them.
  const harness = await Harness.open(
    await SqliteStorage.open(s.db.database),
    { models: createModels(), registry },
    BACKGROUND_CONTEXT,
  );
  const conversation = await harness.createConversation({ ownership: { kind: "ownerless" } }, BACKGROUND_CONTEXT);

  const id = await conversation.commit(
    (tx) => tx.createTask(execTask, { taskId }, { ownership: { kind: "conversation" }, background: true }),
    BACKGROUND_CONTEXT,
  );
  // Scheduling is off until the host resumes it; the phase then drives the executor.
  harness.resume();
  await until(() => s.started.length === 1);
  s.stream.push({ type: "init", sessionId: "session-1" });
  s.stream.push({ type: "result", ok: true, text: "done", costUsd: 0 });

  const settled = await harness.waitForTask(id, BACKGROUND_CONTEXT);
  expect(settled.state).toMatchObject({ status: "terminal", outcome: { status: "completed" } });
  expect(await s.taskRow(taskId)).toMatchObject({ state: "completed" });
  await harness.close(BACKGROUND_CONTEXT);
});

test("the default processStart reads a live pid's start time from ps", () => {
  // One real `ps` call, nothing spawned and no pid signalled: the same pid prints the same text.
  const started = processStartOf(process.pid);
  expect(started).toBeString();
  expect(processStartOf(process.pid)).toBe(started);
});

test("the model of the choice reaches startExecutor: the default at the time, not config's", async () => {
  const s = await setup();
  const taskId = await s.startedTask();
  const drive = driveTask({ ...s.deps, executorModel: (id) => (id === taskId ? "magpie/auto/gpt-6.1-sol" : undefined) }, taskId);
  await until(() => s.started.length === 1);
  expect(s.started[0]!.model).toBe("magpie/auto/gpt-6.1-sol");
  s.stream.push({ type: "init", sessionId: "session-1" });
  s.stream.push({ type: "result", ok: true, text: "done", costUsd: 0 });
  await drive;
});

test("without a choice no model is passed and the backend's own default applies", async () => {
  const s = await setup();
  const taskId = await s.startedTask();
  const drive = driveTask(s.deps, taskId);
  await until(() => s.started.length === 1);
  expect("model" in s.started[0]!).toBe(false);
  s.stream.push({ type: "init", sessionId: "session-1" });
  s.stream.push({ type: "result", ok: true, text: "done", costUsd: 0 });
  await drive;
});

test("the skill library reaches startExecutor only when the deps carry it", async () => {
  const s = await setup();
  const taskId = await s.startedTask();
  const drive = driveTask({ ...s.deps, skillRoot: "/lib/skills-root" }, taskId);
  await until(() => s.started.length === 1);
  expect(s.started[0]!.skillRoot).toBe("/lib/skills-root");
  s.stream.push({ type: "init", sessionId: "session-1" });
  s.stream.push({ type: "result", ok: true, text: "done", costUsd: 0 });
  await drive;

  const plain = await setup();
  const plainId = await plain.startedTask();
  const plainDrive = driveTask(plain.deps, plainId);
  await until(() => plain.started.length === 1);
  expect("skillRoot" in plain.started[0]!).toBe(false);
  plain.stream.push({ type: "init", sessionId: "session-1" });
  plain.stream.push({ type: "result", ok: true, text: "done", costUsd: 0 });
  await plainDrive;
});

test("afterTask runs once the task is over, with the task's id and its row already final", async () => {
  const s = await setup();
  const taskId = await s.startedTask();
  const seen: { id: string; state: string }[] = [];
  const skillLoop = {
    afterTask: async (id: string) => {
      seen.push({ id, state: (await s.taskRow(id)).state as string });
    },
  };
  const drive = driveTask({ ...s.deps, skillLoop }, taskId);
  await until(() => s.started.length === 1);
  s.stream.push({ type: "init", sessionId: "session-1" });
  expect(seen).toEqual([]);
  s.stream.push({ type: "result", ok: false, text: "the build broke", costUsd: 0 });
  await drive;
  // A failed task wrote its skill changes too: they are committed, not lost.
  expect(seen).toEqual([{ id: taskId, state: "failed" }]);
});

test("an afterTask that throws leaves the task as it ended and leaves one stage line", async () => {
  const s = await setup();
  const taskId = await s.startedTask();
  const skillLoop = {
    afterTask: async () => {
      throw new Error("git: not a git repository");
    },
  };
  const drive = driveTask({ ...s.deps, skillLoop }, taskId);
  await until(() => s.started.length === 1);
  s.stream.push({ type: "init", sessionId: "session-1" });
  s.stream.push({ type: "result", ok: true, text: "done", costUsd: 0 });
  await drive;
  expect(await s.taskRow(taskId)).toMatchObject({ state: "completed" });
  expect(s.stages.filter((entry) => entry.stage === "skill_loop_failed")).toEqual([
    { stage: "skill_loop_failed", fields: { task: taskId, message: "git: not a git repository" } },
  ]);
});
