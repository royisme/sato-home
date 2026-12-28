// i61 and i29: a task parked in needs_attention neither blocks a new start nor waits forever for
// an executor that will never confirm a cancel, and a launch that throws refuses the start instead
// of the error escaping. Caller: `bun test`. The fixture is tasks.test.ts's, plus the handles map
// cancel reads and the run-task deps the i29 launch is built from.

import { expect, test } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../db/open";
import type { QuietHours } from "../reach/quiet";
import type { TaskHandle } from "../executor/types";
import { Approvals } from "./approvals";
import { createExecTask, createLaunch } from "./exec-task";
import { Questions } from "./questions";
import { type RunTaskDeps } from "./run-task";
import { SqliteTaskController } from "./tasks";

const ROOT = "/tmp";
const QUIET: QuietHours = { start: "23:00", end: "08:00", timeZone: "America/Toronto" };

/** The controller over a throwaway database, a fake clock and a launch that only records nothing. */
const setup = async () => {
  const db = await openDb(":memory:");
  let now = 1_700_000_000_000;
  const handles = new Map<string, TaskHandle>();
  const cancelled: string[] = [];
  /** A handle whose cancel only records the call: what the needs_attention tests register by id. */
  const fakeHandle = (taskId: string): TaskHandle => ({
    events: (async function* () {})(),
    steer: async () => {},
    cancel: async () => {
      cancelled.push(taskId);
    },
    answer: () => {},
    sessionId: undefined,
  });
  const controller = new SqliteTaskController({
    database: db.database,
    root: ROOT,
    now: () => now,
    handles,
    launch: async () => {},
  });
  // What the i29 test builds its launch from; no phase ever runs, so no executor is started.
  const deps: RunTaskDeps = {
    database: db.database,
    controller,
    approvals: new Approvals({ database: db.database, now: () => now, quiet: QUIET, approvalMinutes: 120 }),
    questions: new Questions({ database: db.database, now: () => now, quiet: QUIET, handles }),
    handles,
    startExecutor: () => {
      throw new Error("no executor is started here");
    },
    root: ROOT,
    now: () => now,
    sleep: () => new Promise<void>(() => {}),
  };
  const start = (requestKey: string) =>
    controller.start({
      requestKey,
      objective: "fix the failing check",
      constraints: ["no new dependencies"],
      acceptance: ["bun test passes"],
    });
  const started = async (requestKey = "session-1:call-1") => {
    const result = await start(requestKey);
    if ("refused" in result) throw new Error(result.refused);
    return result.taskId;
  };
  const row = (taskId: string) =>
    db.database.get<{
      state: string;
      revision: number;
      last_evidence_text: string | null;
    }>("SELECT * FROM ha_tasks WHERE id = ?", taskId);
  const taskCount = async () =>
    (await db.database.get<{ count: number }>("SELECT COUNT(*) AS count FROM ha_tasks"))?.count;
  /** The state the cap expiry and recovery leave a task in (i61's parked task). */
  const needsAttention = (taskId: string) =>
    db.database.run("UPDATE ha_tasks SET state = 'needs_attention' WHERE id = ?", taskId);
  /** One pending approval the parked task still waits on, as the bridge would have written it. */
  const pendingRequest = (taskId: string, revision: number, id = "r-1") =>
    db.database.run(
      `INSERT INTO ha_requests
        (id, task, kind, task_revision, tool, input_redacted, action_digest, spoken_prompt,
         status, expires_at, created_at)
       VALUES (?, ?, 'approval', ?, 'Bash', '{}', ?, ?, 'pending', ?, ?)`,
      id,
      taskId,
      revision,
      `digest-${id}`,
      `Task ${taskId} needs your approval.`,
      now + 60_000,
      now,
    );
  const requestStatus = async (id: string) =>
    (await db.database.get<{ status: string }>("SELECT status FROM ha_requests WHERE id = ?", id))?.status;
  return {
    db,
    now: () => now,
    handles,
    cancelled,
    fakeHandle,
    deps,
    controller,
    start,
    started,
    row,
    taskCount,
    needsAttention,
    pendingRequest,
    requestStatus,
  };
};

type Setup = Awaited<ReturnType<typeof setup>>;

test("a task parked in needs_attention does not refuse a new start (i61)", async () => {
  const s = await setup();
  const parked = await s.started();
  await s.needsAttention(parked);

  const result = await s.start("session-1:call-2");
  if ("refused" in result) throw new Error(result.refused);
  expect(result.taskId).not.toBe(parked);
  expect(await s.taskCount()).toBe(2);
  // The parked row itself is untouched by the new start.
  expect(await s.row(parked)).toMatchObject({ state: "needs_attention", revision: 1 });
});

test("cancelling a parked task with no handle ends it now and retires its request", async () => {
  const s = await setup();
  const taskId = await s.started();
  await s.needsAttention(taskId);
  await s.pendingRequest(taskId, 1);

  expect(await s.controller.cancel(taskId, "never mind")).toBe("cancelled");
  expect(await s.row(taskId)).toMatchObject({
    state: "cancelled",
    revision: 2,
    last_evidence_text: "cancelled: never mind",
  });
  expect(await s.requestStatus("r-1")).toBe("invalidated");
});

test("cancelling a parked task with a registered handle asks the executor as usual", async () => {
  const s = await setup();
  const taskId = await s.started();
  s.handles.set(taskId, s.fakeHandle(taskId));
  await s.needsAttention(taskId);

  expect(await s.controller.cancel(taskId, "enough")).toBe("cancel_requested");
  expect(await s.row(taskId)).toMatchObject({ state: "cancel_requested", revision: 2 });
  expect(s.cancelled).toEqual([taskId]);
});

test("a launch that throws refuses the start, fails the row and frees the slot (i29)", async () => {
  const s = await setup();
  const workspace = mkdtempSync(join(tmpdir(), "ha-i29-"));
  try {
    const ROOT = "/tmp";
    let created = 0;
    const api = {
      createTask: async () => {
        created += 1;
        // The first launch dies at the background task; the second is allowed through.
        if (created === 1) throw new Error("boom");
        return 1;
      },
    } as unknown as Pick<ToolExecutionApi, "createTask">;
    const controller = new SqliteTaskController({
      database: s.db.database,
      root: ROOT,
      now: s.now,
      launch: createLaunch(
        { database: s.db.database, controller: s.controller, execTask: createExecTask(s.deps), context: BACKGROUND_CONTEXT },
        api,
      ),
    });

    const first = await controller.start({
      requestKey: "session-1:call-1",
      objective: "change the notes",
      constraints: [],
      acceptance: [],
    });
    expect(first).toEqual({ refused: "launch failed: boom" });
    expect(
      await s.db.database.get<{ state: string }>("SELECT state FROM ha_tasks WHERE request_key = ?", "session-1:call-1"),
    ).toMatchObject({ state: "failed" });

    // The failed row is terminal, so the very next start is accepted, not refused as active.
    const second = await controller.start({
      requestKey: "session-1:call-2",
      objective: "change the notes",
      constraints: [],
      acceptance: [],
    });
    if ("refused" in second) throw new Error(second.refused);
    expect(second).toMatchObject({ state: "starting" });
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});
