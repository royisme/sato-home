// What the task side does with the host's own report about a write grant (s-sbx-2): a path that
// can never be granted is said to the owner in the owner's language, and every grant leaves one
// audit line. The shared driver fixture, no executor and no sandbox. Caller: `bun test`.

import { expect, test } from "bun:test";
import { driveTask } from "../src/agent/run-task";
import { setup, until } from "../src/agent/run-task-fixture";

const PATH = "/tmp/demo-outside/notes.txt";

test("a refused path is said to the owner, and the line is audited", async () => {
  const s = await setup();
  const taskId = await s.startedTask();
  const drive = driveTask(s.deps, taskId);
  await until(() => s.started.length === 1);
  s.stream.push({ type: "init", sessionId: "session-1" });
  await until(async () => (await s.taskRow(taskId)).state === "running");

  s.stream.push({ type: "grant", path: PATH, outcome: "refused", reason: "a protected file" });
  await until(async () => (await notifications(s, taskId)).length > 0);

  const said = await notifications(s, taskId);
  expect(JSON.parse(said[0]!.payload).text).toBe(
    `Task ${taskId} wanted to write ${PATH}. That path can never be granted.`,
  );
  expect(s.stages.filter((line) => line.stage === "write_grant")).toEqual([
    { stage: "write_grant", fields: { task: taskId, path: PATH, outcome: "refused", via: "host" } },
  ]);
  await end(s, taskId, drive);
});

test("the one automatic retry is audited too, and says nothing to the owner", async () => {
  const s = await setup();
  const taskId = await s.startedTask();
  const drive = driveTask(s.deps, taskId);
  await until(() => s.started.length === 1);
  s.stream.push({ type: "init", sessionId: "session-1" });
  await until(async () => (await s.taskRow(taskId)).state === "running");

  s.stream.push({ type: "grant", path: PATH, outcome: "retried" });
  await until(() => s.stages.some((line) => line.stage === "write_grant"));

  expect(s.stages.filter((line) => line.stage === "write_grant")).toEqual([
    { stage: "write_grant", fields: { task: taskId, path: PATH, outcome: "retried", via: "auto" } },
  ]);
  expect(await notifications(s, taskId)).toEqual([]);
  await end(s, taskId, drive);
});

/** The notification rows of one task, in the order they were written. */
const notifications = async (s: Awaited<ReturnType<typeof setup>>, taskId: string) =>
  s.db.database.all<{ id: string; payload: string }>(
    "SELECT id, payload FROM ha_notifications WHERE task = ? ORDER BY created_at, rowid",
    taskId,
  );

/** The task's end, so the driver finishes and the test does not wait for ever. */
const end = async (
  s: Awaited<ReturnType<typeof setup>>,
  taskId: string,
  drive: Promise<void>,
): Promise<void> => {
  s.stream.push({ type: "result", ok: true, text: "done", costUsd: 0 });
  await until(async () => (await s.taskRow(taskId)).state === "completed");
  await drive;
};
