// A task whose executor never started (a broken sandbox, a spawn error) is tried once more,
// 30 s later, and only the second failure reaches the owner (s-quiet-1). A task that ran is
// never tried again. Caller: `bun test`; the executor is a fake and the clock is the fixture's.

import { expect, test } from "bun:test";
import { driveTask } from "./run-task";
import { until, setup } from "./run-task-fixture";

/** The sleeps the driver asked for, so a test knows when the one retry is waiting. */
const watchedSleep = (s: Awaited<ReturnType<typeof setup>>) => {
  const asked: number[] = [];
  return {
    asked,
    sleep: (ms: number) => {
      asked.push(ms);
      return s.deps.sleep(ms);
    },
  };
};

test("a task whose executor never started is tried once more, and only the second failure is reported", async () => {
  const s = await setup();
  const taskId = await s.startedTask();
  let starts = 0;
  const watched = watchedSleep(s);
  const drive = driveTask(
    {
      ...s.deps,
      sleep: watched.sleep,
      startExecutor: () => {
        starts += 1;
        throw new Error("the sandbox did not start");
      },
    },
    taskId,
  );

  // The first failure waits 30 s and is tried again.
  await until(() => watched.asked.includes(30_000));
  expect(starts).toBe(1);
  await s.advance(30_000);
  await drive;

  expect(starts).toBe(2);
  expect(await s.taskRow(taskId)).toMatchObject({ state: "failed" });
  const notifications = await s.db.database.all<{ kind: string; payload: string }>(
    "SELECT kind, payload FROM ha_notifications WHERE task = ?",
    taskId,
  );
  expect(notifications.map((row) => row.kind)).toEqual(["failed"]);
  expect(notifications[0]!.payload).toContain("the sandbox did not start");
});

test("a sandbox that did not start is tried once more, and the second attempt runs the task", async () => {
  const s = await setup();
  const taskId = await s.startedTask();
  const watched = watchedSleep(s);
  const drive = driveTask({ ...s.deps, sleep: watched.sleep }, taskId);
  await until(() => s.started.length === 1);

  // The executor never came up: the sandbox refused its first write.
  s.stream.push({
    type: "result",
    ok: false,
    text: "沙箱没起来，这个任务没有运行。",
    costUsd: 0,
    startFailed: true,
  });
  await until(() => watched.asked.includes(30_000));
  await s.advance(30_000);

  // The second attempt runs the task, and the first failure is never mentioned.
  await until(() => s.started.length === 2);
  s.stream.push({ type: "init", sessionId: "session-2" });
  s.stream.push({ type: "result", ok: true, text: "one test fixed", costUsd: 0 });
  await drive;

  expect(await s.taskRow(taskId)).toMatchObject({ state: "completed" });
  const notifications = await s.db.database.all<{ kind: string; payload: string }>(
    "SELECT kind, payload FROM ha_notifications WHERE task = ?",
    taskId,
  );
  expect(notifications).toHaveLength(1);
  expect(notifications[0]!.payload).toContain("one test fixed");
});

test("a task that ran is never tried again", async () => {
  const s = await setup();
  const taskId = await s.startedTask();
  const drive = driveTask(s.deps, taskId);
  await until(() => s.started.length === 1);
  s.stream.push({ type: "init", sessionId: "session-1" });
  s.stream.push({ type: "result", ok: false, text: "the build broke", costUsd: 0 });
  await drive;

  expect(s.started).toHaveLength(1);
  expect(await s.taskRow(taskId)).toMatchObject({ state: "failed" });
  const notifications = await s.db.database.all<{ kind: string }>(
    "SELECT kind FROM ha_notifications WHERE task = ?",
    taskId,
  );
  expect(notifications.map((row) => row.kind)).toEqual(["failed"]);
});
