// s-guard-1: four identical consecutive tool_use events cause one interrupt, and four more of the
// same call cancel the session into a failed end with one notice. A varied sequence never trips.
// Caller: `bun test`; the executor is the fixture's fake and the clock is the fixture's pinned one.

import { expect, test } from "bun:test";
import { running, setup, until } from "./run-task-fixture";

/** The same call every time: only the id differs, the way a real executor's ids do. */
const sameCall = (id: string) => ({ type: "tool_use" as const, id, tool: "Bash", input: { command: "bun test" } });

/** How many events the driver has recorded for the task. */
const recorded = async (s: Awaited<ReturnType<typeof setup>>, taskId: string) =>
  (await s.events(taskId)).length;

test("four identical tool_use events interrupt once; four more cancel with a notice", async () => {
  const s = await setup();
  const { taskId, drive } = await running(s);

  // The first three of the same call: nothing happens (created and init are already recorded).
  for (let index = 0; index < 3; index += 1) s.stream.push(sameCall(`t-${index}`));
  await until(async () => (await recorded(s, taskId)) === 5);
  expect(s.calls).toEqual([]);

  // The fourth: exactly one interrupt, the task itself lives on.
  s.stream.push(sameCall("t-3"));
  await until(() => s.calls.includes("steer interrupt "));
  expect(s.calls).toEqual(["steer interrupt "]);
  expect(await s.taskRow(taskId)).toMatchObject({ state: "running" });

  // Four more of the same call: the session is cancelled and the task ends failed, one notice.
  for (let index = 4; index < 8; index += 1) s.stream.push(sameCall(`t-${index}`));
  await drive;

  expect(s.calls).toEqual(["steer interrupt ", "cancel"]);
  expect(await s.taskRow(taskId)).toMatchObject({ state: "failed" });
  const notifications = await s.db.database.all<{ kind: string; payload: string }>(
    "SELECT kind, payload FROM ha_notifications WHERE task = ?",
    taskId,
  );
  expect(notifications.map((row) => row.kind)).toEqual(["failed"]);
  expect(notifications[0]!.payload).toContain("repeated the same tool call");
});

test("a varied sequence never trips the loop guard", async () => {
  const s = await setup();
  const { taskId, drive } = await running(s);

  // Two calls alternating — ping-pong is not a verbatim repeat — then a same-call burst of three.
  for (let index = 0; index < 8; index += 1) {
    s.stream.push(
      index % 2 === 0
        ? { type: "tool_use", id: `a-${index}`, tool: "Read", input: { path: "/tmp/a" } }
        : { type: "tool_use", id: `b-${index}`, tool: "Read", input: { path: "/tmp/b" } },
    );
  }
  for (let index = 0; index < 3; index += 1) s.stream.push(sameCall(`c-${index}`));
  await until(async () => (await recorded(s, taskId)) === 13);
  expect(s.calls).toEqual([]);

  // The task ends the ordinary way: the guard never interrupted — the cancel is the ordinary
  // child stop (i36), not the guard's.
  s.stream.push({ type: "result", ok: true, text: "done", costUsd: 0 });
  await drive;
  expect(await s.taskRow(taskId)).toMatchObject({ state: "completed" });
  expect(s.calls).toEqual(["cancel"]);
});
