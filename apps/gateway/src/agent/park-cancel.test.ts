// Purpose: a task parked by its time cap, or cancelled before a restart, frees the one task slot at once.
import { expect, spyOn, test } from "bun:test";
import { recoverTasks } from "./recover";
import { driveTask, TIME_CAP_MS } from "./run-task";
import { running, setup, TEN_MINUTES, until } from "./run-task-fixture";
import { ACTIVE_SQL } from "./task-model";

test("cancel after expired cap frees the project immediately", async () => {
  const s = await setup();
  const { taskId, drive } = await running(s);
  await s.asleep();
  await s.liveAdvance(TIME_CAP_MS);
  await until(async () => (await s.capRow(taskId)) !== undefined);
  await s.asleep();
  await s.advance(TEN_MINUTES);
  await drive;
  expect(await s.taskRow(taskId)).toMatchObject({ state: "needs_attention", session_id: "session-1" });
  expect(s.handles.has(taskId)).toBe(false);
  expect(s.calls.filter((call) => call === "cancel")).toHaveLength(1);

  expect(await s.controller.cancel(taskId, "enough")).toBe("cancelled");
  expect(await s.taskRow(taskId)).toMatchObject({ state: "cancelled", session_id: "session-1" });
  expect(await s.db.database.get(ACTIVE_SQL)).toBeUndefined();
  const next = await s.controller.start({
    requestKey: "session-1:call-2",
    objective: "the next task",
    constraints: [],
    acceptance: [],
  });
  expect(next).toMatchObject({ state: "starting" });
  expect("taskId" in next && next.taskId).not.toBe(taskId);
});

test("recovery finishes a stored cancel without resuming its session and invalidates stale requests", async () => {
  const s = await setup();
  const { taskId, drive } = await running(s);
  s.stream.end();
  await drive;
  const cap = await s.approvals.registerTimeCap(taskId);
  await s.db.database.run("UPDATE ha_tasks SET state = 'cancel_requested' WHERE id = ?", taskId);
  expect(s.handles.has(taskId)).toBe(false);
  const start = spyOn(s.deps, "startExecutor");
  const record = spyOn(s.controller, "record");
  const finish = spyOn(s.controller, "finish");

  await recoverTasks({ ...s.deps, isAlive: () => false, killGroup: () => {} });
  expect(await s.taskRow(taskId)).toMatchObject({ state: "cancelled", session_id: "session-1" });
  const result = { type: "result", ok: false, text: "cancelled before the restart", costUsd: 0 };
  expect(record).toHaveBeenCalledWith(taskId, result);
  expect(finish).toHaveBeenCalledWith(taskId, result);
  expect(start).not.toHaveBeenCalled();
  expect(await s.requestRow(cap.requestId)).toMatchObject({ status: "invalidated" });
  expect(await s.db.database.get(ACTIVE_SQL)).toBeUndefined();
});

test("a rerun after a park moves nothing: later restarts re-park nothing and stay silent (d-rerunpark-1)", async () => {
  const s = await setup();
  const { taskId, drive } = await running(s);
  s.stream.end();
  await drive;
  await s.db.database.run("UPDATE ha_tasks SET in_flight_tool_seq = 42 WHERE id = ?", taskId);

  // The first restart parks the interrupted tool call and says it once.
  const park = await recoverTasks({ ...s.deps, isAlive: () => false, killGroup: () => {} });
  expect(park.needsAttention).toBe(1);
  const parked = await s.db.database.get<{
    state: string; revision: number; last_evidence_text: string; last_evidence_at: number;
  }>("SELECT state, revision, last_evidence_text, last_evidence_at FROM ha_tasks WHERE id = ?", taskId);
  expect(parked?.state).toBe("needs_attention");
  const notifications = () =>
    s.db.database.all<{ kind: string }>("SELECT kind FROM ha_notifications WHERE task = ?", taskId);
  expect(await notifications()).toEqual([{ kind: "failed" }]);

  // The phase rerun after the kill lands after the park: it writes nothing and starts nothing.
  await driveTask(s.deps, taskId);
  expect(s.started).toHaveLength(1);

  // Two later restarts: the row is untouched, no second notice (the 07:37 defect).
  const second = await recoverTasks({ ...s.deps, isAlive: () => false, killGroup: () => {} });
  const third = await recoverTasks({ ...s.deps, isAlive: () => false, killGroup: () => {} });
  expect(second.needsAttention).toBe(0);
  expect(third.needsAttention).toBe(0);
  expect(await s.db.database.get(
    "SELECT state, revision, last_evidence_text, last_evidence_at FROM ha_tasks WHERE id = ?",
    taskId,
  )).toEqual(parked);
  expect(await notifications()).toEqual([{ kind: "failed" }]);
});

test("a rerun after the owner's cancel leaves it: recovery still ends the task cancelled (d-rerunpark-1)", async () => {
  const s = await setup();
  const { taskId, drive } = await running(s);
  s.stream.end();
  await drive;
  await s.db.database.run("UPDATE ha_tasks SET state = 'cancel_requested' WHERE id = ?", taskId);

  // The phase rerun lands between the owner's cancel and the recovery pass: it must not undo it.
  await driveTask(s.deps, taskId);
  expect(s.started).toHaveLength(1);

  await recoverTasks({ ...s.deps, isAlive: () => false, killGroup: () => {} });
  expect(await s.taskRow(taskId)).toMatchObject({ state: "cancelled", session_id: "session-1" });
  expect(await s.db.database.get(ACTIVE_SQL)).toBeUndefined();
});
