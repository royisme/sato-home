// The approval poller can expire a cap before the driver wakes for its next tick.
import { expect, test } from "bun:test";
import { TIME_CAP_MS } from "./run-task";
import { TEN_MINUTES, until, setup, running, type RequestRow } from "./run-task-fixture";

test("a cap expired by the approval poller still interrupts and keeps its session", async () => {
  const s = await setup();
  const { taskId, drive } = await running(s);
  await s.asleep();
  await s.liveAdvance(TIME_CAP_MS);
  const cap = (await s.capRow(taskId)) as RequestRow;

  // Advance time without waking the driver: the independent approval poll wins.
  s.clock.now += TEN_MINUTES;
  expect(await s.approvals.expireDue(s.clock.now)).toEqual([{ requestId: cap.id, taskId, driverStops: true }]);
  await s.advance(0);
  await drive;

  expect(await s.taskRow(taskId)).toMatchObject({ state: "needs_attention", revision: cap.task_revision + 1, session_id: "session-1" });
  expect(await s.requestRow(cap.id)).toMatchObject({ status: "expired" });
  expect(s.calls).toEqual(["steer interrupt ", "cancel"]);
  expect(s.handles.get(taskId)).toBeUndefined();
});

test("an unanswered overnight approval still reaches the cap's ten-minute stop", async () => {
  const s = await setup();
  s.clock.now = Date.parse("2026-11-06T04:10:00Z");
  const { taskId, drive } = await running(s);
  // The hour is used running (k-taskcap-1) and no tick saw it yet: the approval's park is asked at once.
  s.clock.now += TIME_CAP_MS;
  s.stream.push({ type: "approval_request", requestId: "night-approval", tool: "Bash", input: { command: "bun test" } });
  await until(async () => (await s.capRow(taskId)) !== undefined);
  await s.asleep();
  const cap = (await s.capRow(taskId)) as RequestRow;
  const approval = (await s.requestRow("night-approval")) as RequestRow;
  expect(approval.expires_at).toBeGreaterThan(cap.expires_at);

  await s.advance(TEN_MINUTES);
  await drive;
  expect(await s.taskRow(taskId)).toMatchObject({ state: "needs_attention", session_id: "session-1" });
  expect(s.calls).toEqual(["steer interrupt ", "cancel"]);
  expect(await s.controller.answer(cap.id, "allow", cap.task_revision, cap.action_digest, { via: "page" }))
    .toEqual({ rejected: "expired" });
});
