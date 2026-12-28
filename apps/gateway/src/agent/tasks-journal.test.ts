// Recording a task event writes its one journal row in the same transaction: a failing journal write leaves neither row (k-coord-1).
import { expect, test } from "bun:test";
import { setup } from "../../test/m2-fixture";

const count = async (database: Awaited<ReturnType<typeof setup>>["db"]["database"], table: string): Promise<number> =>
  (await database.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`))?.n ?? 0;

test("an init, a progress line and a cut text give one journal row each, with conv NULL and the task id", async () => {
  const tasks = await setup();
  try {
    const taskId = await tasks.started();
    const before = await count(tasks.db.database, "ha_events");
    await tasks.controller.record(taskId, { type: "init", sessionId: "session" });
    await tasks.controller.record(taskId, { type: "progress", text: "p".repeat(2500) });
    const rows = await tasks.db.database.all<{ kind: string; conv: string | null; task: string; payload: string }>(
      "SELECT kind, conv, task, payload FROM ha_events ORDER BY seq",
    );
    const added = rows.slice(before);
    expect(added.map((row) => [row.kind, row.conv, row.task])).toEqual([
      ["task_state", null, taskId],
      ["task_progress", null, taskId],
    ]);
    expect(JSON.parse(added[0]!.payload)).toMatchObject({ type: "init", state: "running" });
    expect((JSON.parse(added[1]!.payload) as { text: string }).text).toHaveLength(2000);
  } finally {
    await tasks.db.close();
  }
});

test("a finding is one task_progress row that keeps type finding and its text (k-finding-1)", async () => {
  const tasks = await setup();
  try {
    const taskId = await tasks.started();
    const before = await count(tasks.db.database, "ha_events");
    await tasks.controller.record(taskId, { type: "finding", text: "The first answer was wrong." });
    const rows = await tasks.db.database.all<{ kind: string; conv: string | null; task: string; payload: string }>(
      "SELECT kind, conv, task, payload FROM ha_events ORDER BY seq",
    );
    const added = rows.slice(before);
    expect(added.map((row) => [row.kind, row.conv, row.task])).toEqual([["task_progress", null, taskId]]);
    expect(JSON.parse(added[0]!.payload)).toMatchObject({ type: "finding", text: "The first answer was wrong." });
  } finally {
    await tasks.db.close();
  }
});

test("a failing journal write leaves no task event either", async () => {
  const tasks = await setup();
  try {
    const taskId = await tasks.started();
    const events = await count(tasks.db.database, "ha_task_events");
    await tasks.db.database.run("ALTER TABLE ha_events RENAME TO ha_events_gone");
    await expect(tasks.controller.record(taskId, { type: "progress", text: "step" })).rejects.toThrow();
    expect(await count(tasks.db.database, "ha_task_events")).toBe(events);
    expect(await count(tasks.db.database, "ha_events_gone")).toBe(0);
  } finally {
    await tasks.db.close();
  }
});
