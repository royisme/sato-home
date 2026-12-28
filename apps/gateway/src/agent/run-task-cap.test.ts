// Night time-cap paths with an injected clock; no executor or provider is reached.
import { expect, test } from "bun:test";
import type { TaskHandle } from "../executor/types";
import { recoverTasks } from "./recover";
import { TIME_CAP_MS } from "./run-task";
import { START, TEN_MINUTES, taskDirOf, until, setup, running, type RequestRow } from "./run-task-fixture";

test("the time cap asks first, and the owner's allow buys one more hour", async () => {
  const s = await setup();
  const { taskId, drive } = await running(s);
  expect(await s.taskRow(taskId)).toMatchObject({ timeout_at: START + TIME_CAP_MS });

  // The hour is up: the question is a request row, the task waits for the answer.
  await s.asleep();
  await s.liveAdvance(TIME_CAP_MS);
  await until(async () => (await s.capRow(taskId)) !== undefined);
  const cap = (await s.capRow(taskId)) as RequestRow;
  expect(cap).toMatchObject({ status: "pending", expires_at: START + TIME_CAP_MS + TEN_MINUTES });
  expect(cap.spoken_prompt).toContain("one more hour");
  expect(await s.taskRow(taskId)).toMatchObject({ state: "waiting_user" });
  const notice = await s.db.database.get<{ payload: string }>(
    "SELECT payload FROM ha_notifications WHERE task = ? AND kind = 'approval_needed'",
    taskId,
  );
  expect(JSON.parse(notice!.payload)).toMatchObject({ requestId: cap.id, text: cap.spoken_prompt });

  s.clock.now += 2 * 60_000;
  expect(await s.controller.answer(cap.id, "allow", cap.task_revision, cap.action_digest, { via: "page" })).toBe("approved");
  expect(await s.taskRow(taskId)).toMatchObject({ state: "running", timeout_at: START + 2 * TIME_CAP_MS });
  expect(await s.controller.answer(cap.id, "allow", cap.task_revision, cap.action_digest, { via: "page" }))
    .toEqual({ rejected: "stale" });
  await s.asleep();
  await s.advance(3000);
  // The deadline moved; the session was never interrupted.
  expect(await s.taskRow(taskId)).toMatchObject({ timeout_at: START + 2 * TIME_CAP_MS });
  // The answer is also handed to the handle; no tool call was parked, so the executor ignores that id.
  expect(s.calls).toEqual([`answer ${cap.id} allow`]);

  s.stream.push({ type: "result", ok: true, text: "done", costUsd: 0 });
  await drive;
  expect(await s.taskRow(taskId)).toMatchObject({ state: "completed" });
});

test("a denied time cap interrupts into needs_attention and keeps the session", async () => {
  const s = await setup();
  const { taskId, drive } = await running(s);
  await s.asleep();
  await s.liveAdvance(TIME_CAP_MS);
  await until(async () => (await s.capRow(taskId)) !== undefined);
  const cap = (await s.capRow(taskId)) as RequestRow;

  expect(await s.controller.answer(cap.id, "deny", cap.task_revision, cap.action_digest, { via: "page" })).toBe("denied");
  await s.asleep();
  await s.advance(3000);
  await drive;
  expect(s.calls).toEqual([`answer ${cap.id} deny`, "steer interrupt ", "cancel"]);
  expect(await s.taskRow(taskId)).toMatchObject({ state: "needs_attention", session_id: "session-1" });
  expect(await s.requestRow(cap.id)).toMatchObject({ status: "denied" });
  expect(s.handles.get(taskId)).toBeUndefined();
});

test("a time cap nobody answers interrupts the session and drops the handle", async () => {
  const s = await setup();
  const { taskId, drive } = await running(s);
  await s.asleep();
  await s.liveAdvance(TIME_CAP_MS);
  await until(async () => (await s.capRow(taskId)) !== undefined);
  const cap = (await s.capRow(taskId)) as RequestRow;

  await s.asleep();
  await s.advance(TEN_MINUTES);
  await drive;

  expect(await s.requestRow(cap.id)).toMatchObject({ status: "expired" });
  expect(await s.taskRow(taskId)).toMatchObject({
    state: "needs_attention",
    // `waiting_user` was revision 3, so the interrupt's state is 4.
    revision: 4,
  });
  expect(s.calls).toEqual(["steer interrupt ", "cancel"]);
  // The stored session survives for a resume; the driver drops the handle and cancels the child.
  expect(s.handles.get(taskId)).toBeUndefined();
  expect(s.calls.filter((call) => call === "cancel")).toHaveLength(1);
});

const MINUTE = 60_000;
const timeCaps = (s: Awaited<ReturnType<typeof setup>>, taskId: string) =>
  s.db.database.all<RequestRow>("SELECT * FROM ha_requests WHERE task = ? AND kind = 'time_cap' ORDER BY created_at", taskId);
const parkOnApproval = async (s: Awaited<ReturnType<typeof setup>>, taskId: string, requestId: string) => {
  s.stream.push({ type: "approval_request", requestId, tool: "Bash", input: { command: "bun test" } });
  await until(async () => (await s.taskRow(taskId)).state === "waiting_user");
};
const allow = async (s: Awaited<ReturnType<typeof setup>>, requestId: string) => {
  const request = (await s.requestRow(requestId)) as RequestRow;
  return s.controller.answer(requestId, "allow", request.task_revision, request.action_digest, { via: "page" });
};

test("two hours parked on an overnight approval do not use the task's hour (k-taskcap-1)", async () => {
  const s = await setup();
  s.clock.now = Date.parse("2026-11-06T04:10:00Z");
  const { taskId, drive } = await running(s);

  // The approval parks the task before the hour is up; overnight nobody answers it for two hours.
  await parkOnApproval(s, taskId, "req-1");
  await s.asleep();
  await s.advance(2 * TIME_CAP_MS);
  await s.asleep();
  await s.advance(3000);
  expect(await timeCaps(s, taskId)).toEqual([]);
  expect(await s.taskRow(taskId)).toMatchObject({ state: "waiting_user", active_ms: 0, active_since: null });

  expect(await allow(s, "req-1")).toBe("approved");
  await s.asleep();
  await s.advance(3000);
  expect(await s.taskRow(taskId)).toMatchObject({ state: "running" });
  expect(await timeCaps(s, taskId)).toEqual([]);

  s.stream.push({ type: "result", ok: true, text: "done", costUsd: 0 });
  await drive;
  expect(await s.taskRow(taskId)).toMatchObject({ state: "completed", active_since: null });
});

test("30 running minutes, two hours waiting and 31 more running minutes reach the cap (k-taskcap-1)", async () => {
  const s = await setup();
  // At night, so the approval outlives the two hours nobody answers it.
  s.clock.now = Date.parse("2026-11-06T04:10:00Z");
  const { taskId, drive } = await running(s);
  await s.asleep();
  await s.liveAdvance(30 * MINUTE);
  await parkOnApproval(s, taskId, "req-1");
  await s.asleep();
  await s.advance(2 * TIME_CAP_MS);
  expect(await timeCaps(s, taskId)).toEqual([]);
  expect(await allow(s, "req-1")).toBe("approved");

  await s.asleep();
  // 30 + 29 running minutes: not yet the hour; two more minutes (61 in all) reach it.
  await s.liveAdvance(29 * MINUTE);
  expect(await timeCaps(s, taskId)).toEqual([]);
  await s.liveAdvance(2 * MINUTE);
  await until(async () => (await timeCaps(s, taskId)).length === 1);
  expect(await timeCaps(s, taskId)).toMatchObject([{ status: "pending" }]);
  expect(await s.taskRow(taskId)).toMatchObject({ state: "waiting_user", active_since: null });
  const { active_ms: activeMs } = (await s.taskRow(taskId)) as unknown as { active_ms: number };
  expect(activeMs).toBeGreaterThanOrEqual(TIME_CAP_MS);

  expect(await s.controller.cancel(taskId, "the test is done")).toBe("cancel_requested");
  s.stream.push({ type: "result", ok: false, text: "interrupted", costUsd: 0 });
  await drive;
});

test("the owner's allow on the cap buys another full hour of running time (k-taskcap-1)", async () => {
  const s = await setup();
  const { taskId, drive } = await running(s);
  await s.asleep();
  await s.liveAdvance(TIME_CAP_MS);
  await until(async () => (await timeCaps(s, taskId)).length === 1);
  const [first] = await timeCaps(s, taskId);
  expect(await allow(s, first!.id)).toBe("approved");
  await s.asleep();
  await s.advance(3000);
  expect(await s.taskRow(taskId)).toMatchObject({ state: "running", active_ms: 0, active_since: START + TIME_CAP_MS + 3000 });

  await s.liveAdvance(TIME_CAP_MS - 10 * MINUTE);
  expect(await timeCaps(s, taskId)).toHaveLength(1);
  await s.liveAdvance(10 * MINUTE);
  await until(async () => (await timeCaps(s, taskId)).length === 2);
  expect((await timeCaps(s, taskId))[1]).toMatchObject({ status: "pending" });

  expect(await s.controller.cancel(taskId, "the test is done")).toBe("cancel_requested");
  s.stream.push({ type: "result", ok: false, text: "interrupted", costUsd: 0 });
  await drive;
});

test("the cap is evaluated on the state change itself, not only on the 3 s tick (i37)", async () => {
  const s = await setup();
  const { taskId, drive } = await running(s);

  // The hour is up, but no tick has fired: only the clock moved, the cap sleeper still waits. The hour was
  // used running (k-taskcap-1), so the park that follows is asked at once.
  s.clock.now += TIME_CAP_MS;
  // The event that parks the task on an approval is the state change: the cap is asked at once,
  // with no `advance` to wake the tick.
  s.stream.push({ type: "approval_request", requestId: "req-1", tool: "Bash", input: { command: "bun test" } });
  await until(async () => (await s.capRow(taskId)) !== undefined);
  const cap = (await s.capRow(taskId)) as RequestRow;
  expect(cap).toMatchObject({ status: "pending", expires_at: START + TIME_CAP_MS + TEN_MINUTES });
  expect(await s.taskRow(taskId)).toMatchObject({ state: "waiting_user" });

  // The task ends through the ordinary stop: the cap row dies with the cancel, not the session.
  expect(await s.controller.cancel(taskId, "the test is done")).toBe("cancel_requested");
  s.stream.push({ type: "result", ok: false, text: "interrupted", costUsd: 0 });
  await drive;
  expect(await s.taskRow(taskId)).toMatchObject({ state: "cancelled" });
  expect(await s.requestRow(cap.id)).toMatchObject({ status: "invalidated" });
});

test.each(["expired", "denied"] as const)("a %s cap keeps its session and stays paused across a restart", async (ending) => {
  const s = await setup();
  const { taskId, drive } = await running(s);
  await s.asleep();
  await s.liveAdvance(TIME_CAP_MS);
  await until(async () => (await s.capRow(taskId)) !== undefined);
  const first = (await s.capRow(taskId)) as RequestRow;

  if (ending === "denied") {
    await s.controller.answer(first.id, "deny", first.task_revision, first.action_digest, { via: "page" });
  }
  await s.asleep();
  await s.advance(TEN_MINUTES);
  await drive;

  // The night ending: the task waits for the owner, the session id and the handle are kept.
  expect(await s.taskRow(taskId)).toMatchObject({ state: "needs_attention", session_id: "session-1" });
  expect(s.handles.get(taskId)).toBeUndefined();

  // A restart does not resume a task that waits for the owner (s-rec-1): the session id stays on
  // the row, so the owner's own resume can pick it up.
  const restarted = new Map<string, TaskHandle>();
  await recoverTasks({ ...s.deps, handles: restarted, isAlive: () => false, killGroup: () => undefined });
  expect(s.started.length).toBe(1);
  expect(restarted.has(taskId)).toBe(false);
  expect(await s.taskRow(taskId)).toMatchObject({ state: "needs_attention", session_id: "session-1" });
});
