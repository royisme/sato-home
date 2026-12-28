// s-guard-1: a task's init event retains the model it ran on, so a later review reads the real
// model after restarts and default-model switches, and the result is recorded through
// `recordedEvent`. Caller: `bun test`; the executor is the fixture's fake, the clock the
// fixture's pinned one.

import { expect, test } from "bun:test";
import { running, setup } from "./run-task-fixture";

test("the init event retains the task model for review after the default changes", async () => {
  const s = await setup();
  const model = "magpie/auto/gpt-6.1-sol";
  s.deps.executorModel = () => model;
  const { taskId, drive } = await running(s);
  s.deps.executorModel = () => "magpie/group/deepseek-flash";
  s.stream.push({ type: "result", ok: true, text: "done", costUsd: 0 });
  await drive;
  const init = await s.db.database.get<{ payload: string }>(
    "SELECT payload FROM ha_task_events WHERE task = ? AND kind = 'init'", taskId,
  );
  expect(JSON.parse(init!.payload)).toMatchObject({ type: "init", model });
  expect(s.started[0]!.model).toBe(model);
});
