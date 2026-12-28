// Proves a routine's or wake-started task's approval at night is denied by policy with no ask and one quiet notice.
import { expect, test } from "bun:test";
import type { QuietHours } from "../reach/quiet";
import { createNotifier } from "../reach/notify";
import { actionDigest } from "./approvals";
import { createTaskRound } from "./task-round";
import { driveTask, TIME_CAP_MS } from "./run-task";
import { setup, until, taskDirOf, ROOT } from "./run-task-fixture";
import { SqliteTaskController } from "./tasks";

const QUIET: QuietHours = { start: "23:00", end: "08:00", timeZone: "America/Toronto" };

for (const input of [{ command: "outside-scope" }, { writeGrant: { path: "/outside" } }]) {
  test(`a routine approval at 03:00 is denied by policy without an owner notification (${JSON.stringify(input)})`, async () => {
    const s = await setup();
    try {
      s.clock.now = Date.parse("2026-11-06T08:00:00Z");
      const result = await s.controller.start({
        requestKey: `routine:test:${s.clock.now}`, objective: "review",
        constraints: [], acceptance: [], startedVia: "routine",
      });
      if ("refused" in result) throw new Error(result.refused);
      const answers: string[] = [];
      const round = createTaskRound(s.deps, {
        taskId: result.taskId,
        handle: {
          events: (async function* () {})(), sessionId: undefined,
          steer: async () => {}, cancel: async () => {},
          answer: (id, decision) => { answers.push(`${id}:${decision}`); },
        },
        model: "magpie/test", progress: () => {}, lookAtCap: async () => false,
      });
      const event = { type: "approval_request" as const, requestId: "routine-req", tool: "Bash", input };
      expect(await round(event)).toEqual({ kind: "continue" });
      expect(answers).toEqual(["routine-req:deny"]);
      const task = await s.taskRow(result.taskId);
      expect(task.state).toBe("running");
      expect(await s.db.database.get("SELECT status, answered_via, answered_at, heard_text, action_digest FROM ha_requests"))
        .toEqual({
          status: "denied", answered_via: "policy", answered_at: s.clock.now, heard_text: null,
          action_digest: actionDigest({ tool: event.tool, input, taskId: result.taskId, taskRevision: task.revision }),
        });
      expect(await s.controller.requests()).toEqual([]);
      expect(await s.db.database.all("SELECT * FROM ha_notifications")).toEqual([]);
      expect(await s.approvals.expireDue(s.clock.now + 24 * 60 * 60_000)).toEqual([]);
      expect(await s.controller.answer("routine-req", "allow", task.revision,
        actionDigest({ tool: event.tool, input, taskId: result.taskId, taskRevision: task.revision }),
        { via: "telegram" })).toEqual({ rejected: "stale" });
    } finally { await s.db.close(); }
  });
}

// Purpose: a wake-started task gets the same unattended approval policy as a routine-started one.
test("a wake-started task's approval at 03:00 is denied by policy, like a routine-started one's", async () => {
  const s = await setup();
  try {
    s.clock.now = Date.parse("2026-11-06T08:00:00Z");
    const result = await s.controller.start({
      requestKey: `wake:test:${s.clock.now}`, objective: "review",
      constraints: [], acceptance: [], startedVia: "wake",
    });
    if ("refused" in result) throw new Error(result.refused);
    const event = { type: "approval_request" as const, requestId: "wake-req", tool: "Bash", input: { command: "outside-scope" } };
    const round = createTaskRound(s.deps, {
      taskId: result.taskId,
      handle: {
        events: (async function* () {})(), sessionId: undefined,
        steer: async () => {}, cancel: async () => {},
        answer: () => {},
      },
      model: "magpie/test", progress: () => {}, lookAtCap: async () => false,
    });
    expect(await round(event)).toEqual({ kind: "continue" });
    expect(await s.db.database.get("SELECT status, answered_via FROM ha_requests")).toEqual({
      status: "denied", answered_via: "policy",
    });
    expect(await s.taskRow(result.taskId)).toMatchObject({ state: "running" });
    expect(await s.db.database.all("SELECT * FROM ha_notifications")).toEqual([]);
  } finally { await s.db.close(); }
});

test("a routine's hour ends by policy at 03:00: no ask, the task fails, one quiet notice", async () => {
  const s = await setup();
  try {
    // 03:00 in Toronto: a routine that ran since 02:00 reaches its hour deep in the night.
    s.clock.now = Date.parse("2026-11-06T08:00:00Z");
    const startedAt = s.clock.now;
    // The contact path's notifier owns the notification rows, so the night rule applies to them.
    const controller = new SqliteTaskController({
      database: s.db.database,
      root: ROOT,
      now: () => s.clock.now,
      handles: s.handles,
      notifier: createNotifier({ database: s.db.database, now: () => s.clock.now, quiet: QUIET }),
      launch: async (task) => {
        await s.db.database.run(
          "UPDATE ha_tasks SET worktree_path = ? WHERE id = ?",
          taskDirOf(task.taskId),
          task.taskId,
        );
      },
    });
    const result = await controller.start({
      requestKey: "routine:cap", objective: "review",
      constraints: [], acceptance: [], startedVia: "routine",
    });
    if ("refused" in result) throw new Error(result.refused);
    const drive = driveTask({ ...s.deps, controller }, result.taskId);
    await until(() => s.started.length === 1);
    s.stream.push({ type: "init", sessionId: "session-1" });
    await until(async () => (await s.taskRow(result.taskId)).state === "running");
    await s.asleep();
    await s.liveAdvance(TIME_CAP_MS);
    await drive;

    const cap = await s.db.database.get<{ status: string; answered_via: string | null; answered_at: number }>(
      "SELECT status, answered_via, answered_at FROM ha_requests WHERE task = ? AND kind = 'time_cap'",
      result.taskId,
    );
    expect(cap).toEqual({ status: "denied", answered_via: "policy", answered_at: startedAt + TIME_CAP_MS });
    // The task ends failed through the ordinary path, so no `needs_attention` row is left to clear.
    expect(await s.taskRow(result.taskId)).toMatchObject({ state: "failed" });
    expect(s.handles.has(result.taskId)).toBe(false);
    expect(s.calls.filter((call) => call === "cancel")).toHaveLength(1);
    // The one notice is the failed end, held for the morning: the task is host-started (night-send).
    expect(await s.db.database.all("SELECT kind FROM ha_notifications WHERE kind = 'approval_needed'")).toEqual([]);
    expect(await s.db.database.all("SELECT status, kind FROM ha_notifications"))
      .toEqual([{ status: "queued_quiet", kind: "failed" }]);
  } finally { await s.db.close(); }
});
