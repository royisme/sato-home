// Shared in-memory driver fixture: injected clock, executor events and cap ticks.
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { openDb } from "../db/open";
import type { QuietHours } from "../reach/quiet";
import type { ExecutorKind } from "../executor";
import type { StartTaskParams, TaskEvent, TaskHandle, TaskLive } from "../executor/types";
import { Approvals } from "./approvals";
import type { CommandRunner } from "./checks";
import { Questions } from "./questions";
import { driveTask, type RunTaskDeps } from "./run-task";
import { SqliteTaskController } from "./tasks";

/** The agent home the fixture's tasks run in: a directory that exists, as `taskDirectory` requires. */
export const ROOT = realpathSync(tmpdir());
const QUIET: QuietHours = { start: "23:00", end: "08:00", timeZone: "America/Toronto" };
/** 2026-11-05 19:00Z is 14:00 in Toronto: outside quiet hours. */
export const START = Date.parse("2026-11-05T19:00:00Z");
export const TEN_MINUTES = 10 * 60 * 1000;

/** The task directory the test's launch stores in place of `createLaunch`. */
export const taskDirOf = (taskId: string) => `/tmp/demo-wt/${taskId}`;

/** The process ids a fake executor reports; the driver must store both in the row. */
export const PID = 4242;
/** What the injected `processStart` answers for PID. */
export const START_OF_PID = "Thu  5 Nov 10:00:00 2026";

/** Let real work (promise chains, database writes) run while the fake clock stands still. */
export const settle = async (rounds = 1) => {
  for (let index = 0; index < rounds; index++) await new Promise<void>((resolve) => setTimeout(resolve, 0));
};

export const until = async (reached: () => boolean | Promise<boolean>) => {
  for (let round = 0; round < 200; round++) {
    if (await reached()) return;
    await settle();
  }
  throw new Error("condition not reached");
};

/** What the executor reports, as the driver sees it: events pushed, nothing spawned. */
type Stream = {
  handle: TaskHandle;
  push(event: TaskEvent): void;
  end(): void;
  /** Make the next read (or the parked one) throw: a child that died mid-stream. */
  fail(error: Error): void;
  /** What the executor says it is doing (s-prog-1): a test moves it the way the wire would. */
  live: TaskLive;
};

/** The executor's event shape: a queue that a push wakes, and an end after `cancel` or a child exit. */
const stream = (calls: string[]): Stream => {
  const queue: TaskEvent[] = [];
  let wake: (() => void) | undefined;
  let failer: ((error: Error) => void) | undefined;
  let failure: Error | undefined;
  let finished = false;
  const live: TaskLive = { tools: [], line: "", moves: 0, movedAt: 0 };
  const handle: TaskHandle = {
    events: {
      async *[Symbol.asyncIterator]() {
        while (true) {
          const next = queue.shift();
          if (next !== undefined) {
            yield next;
            continue;
          }
          if (failure !== undefined) throw failure;
          if (finished) return;
          await new Promise<void>((resolve, reject) => {
            wake = resolve;
            failer = reject;
          });
        }
      },
    },
    steer: async (text, mode) => {
      calls.push(`steer ${mode} ${text}`);
    },
    cancel: async () => {
      calls.push("cancel");
    },
    answer: (requestId, decision) => {
      calls.push(`answer ${requestId} ${decision}`);
    },
    sessionId: undefined,
    live,
  };
  return {
    handle,
    live,
    push: (event) => {
      queue.push(event);
      wake?.();
      wake = undefined;
    },
    end: () => {
      finished = true;
      wake?.();
      wake = undefined;
    },
    fail: (error) => {
      failure = error;
      if (failer !== undefined) failer(error);
      else wake?.();
      wake = undefined;
      failer = undefined;
    },
  };
};

type TaskRow = {
  state: string;
  revision: number;
  session_id: string | null;
  timeout_at: number | null;
  executor_pid: number | null;
  executor_pgid: number | null;
  executor_pid_start: string | null;
};

export type RequestRow = {
  id: string;
  kind: string;
  task_revision: number;
  action_digest: string;
  status: string;
  expires_at: number;
  spoken_prompt: string;
};

export const setup = async (run: CommandRunner = async () => ({ exitCode: 0, output: "" })) => {
  const db = await openDb(":memory:");
  const clock = { now: START };
  const handles = new Map<string, TaskHandle>();
  const calls: string[] = [];
  /** The stage lines the driver wrote (s-sbx-2): the audit of a write grant. */
  const stages: { stage: string; fields: Record<string, unknown> }[] = [];
  const started: StartTaskParams[] = [];
  /** The backend each start named: the row's stored kind, which the driver must use. */
  const startedKinds: ExecutorKind[] = [];
  let current: Stream | undefined;
  /** The sleeper the driver is waiting on; `advance` is what wakes it. */
  const sleepers: (() => void)[] = [];

  const startExecutor = (kind: ExecutorKind, params: StartTaskParams): TaskHandle => {
    startedKinds.push(kind);
    started.push(params);
    params.onSpawn?.(PID, PID);
    current = stream(calls);
    return current.handle;
  };
  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      // Only the clock moves time here, so the wait is answered by `advance`, not by `ms`.
      void ms;
      sleepers.push(resolve);
    });

  const controller = new SqliteTaskController({
    database: db.database,
    root: ROOT,
    now: () => clock.now,
    handles,
    onStage: (stage, fields) => stages.push({ stage, fields: fields ?? {} }),
    // What `createLaunch` stores on the row.
    launch: async (task) => {
      await db.database.run(
        "UPDATE ha_tasks SET worktree_path = ? WHERE id = ?",
        taskDirOf(task.taskId),
        task.taskId,
      );
    },
    // No check is spawned at the end of a task (s-done-2); the goal rounds' checks run this fake.
    run,
  });
  const approvals = new Approvals({
    database: db.database,
    now: () => clock.now,
    quiet: QUIET,
    approvalMinutes: 120,
    handles,
    onQuestionExpired: (requestId, taskId) => handles.get(taskId)?.choose?.(requestId, undefined),
    onStage: (stage, fields) => stages.push({ stage, fields: fields ?? {} }),
  });
  const questions = new Questions({ database: db.database, now: () => clock.now, quiet: QUIET, handles });
  const deps: RunTaskDeps = {
    database: db.database,
    controller,
    approvals,
    questions,
    handles,
    startExecutor,
    root: ROOT,
    run,
    isRepository: () => false,
    now: () => clock.now,
    sleep,
    onStage: (stage, fields) => stages.push({ stage, fields: fields ?? {} }),
    // The start time the real `ps` would print for PID; the driver stores it with the numbers.
    processStart: () => START_OF_PID,
  };

  /** A task the controller started: row `starting`, revision 1, its directory recorded. */
  const startedTask = async () => {
    const result = await controller.start({
      requestKey: "session-1:call-1",
      objective: "fix the failing check",
      constraints: ["no new dependencies"],
      acceptance: ["bun test passes"],
    });
    if ("refused" in result) throw new Error(result.refused);
    return result.taskId;
  };

  /** The driver's first look at the clock: it is waiting for an event or for the cap tick. */
  const asleep = () => until(() => sleepers.length > 0);
  const advance = async (ms: number) => {
    clock.now += ms;
    for (const wake of sleepers.splice(0)) wake();
    await settle(20);
  };
  /**
   * Advance while the executor keeps working: one progress event per stretch keeps the stall
   * watchdog (s-stall-1) quiet — the hour the cap tests buy is work, not silence.
   */
  const liveAdvance = async (ms: number) => {
    for (let left = ms; left > 0; ) {
      const step = Math.min(left, TEN_MINUTES);
      current?.push({ type: "progress", text: "still working" });
      await settle(5);
      await advance(step);
      left -= step;
    }
  };

  const taskRow = async (taskId: string) =>
    (await db.database.get<TaskRow>("SELECT * FROM ha_tasks WHERE id = ?", taskId)) as TaskRow;
  const events = (taskId: string) =>
    db.database.all<{ kind: string }>("SELECT kind FROM ha_task_events WHERE task = ? ORDER BY seq", taskId);
  const capRow = (taskId: string) =>
    db.database.get<RequestRow>(
      "SELECT * FROM ha_requests WHERE task = ? AND kind = 'time_cap' ORDER BY created_at DESC, rowid DESC LIMIT 1",
      taskId,
    );
  const requestRow = (requestId: string) =>
    db.database.get<RequestRow>("SELECT * FROM ha_requests WHERE id = ?", requestId);

  return {
    db,
    clock,
    handles,
    calls,
    stages,
    started,
    startedKinds,
    deps,
    controller,
    approvals,
    questions,
    startedTask,
    asleep,
    advance,
    liveAdvance,
    taskRow,
    events,
    capRow,
    requestRow,
    get stream(): Stream {
      if (current === undefined) throw new Error("no executor started");
      return current;
    },
  };
};

type Setup = Awaited<ReturnType<typeof setup>>;

/** The USD the result event carries: the money the task's cost record holds. */
export const recordedCost = async (s: Setup, taskId: string): Promise<number | undefined> => {
  const row = await s.db.database.get<{ payload: string }>(
    "SELECT payload FROM ha_task_events WHERE task = ? AND kind = 'result'",
    taskId,
  );
  return row === undefined ? undefined : (JSON.parse(row.payload) as { costUsd?: number }).costUsd;
};

/** A task that is running: the executor reported its session. */
export const running = async (s: Setup) => {
  const taskId = await s.startedTask();
  const drive = driveTask(s.deps, taskId);
  await until(() => s.started.length === 1);
  s.stream.push({ type: "init", sessionId: "session-1" });
  await until(async () => (await s.taskRow(taskId)).state === "running");
  return { taskId, drive };
};
