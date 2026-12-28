// The m2 fixture: one real `SqliteTaskController`, its approvals bridge and a scripted executor, on
// the same database a test can also hand to `startVoiceLoop`. Callers: `test/m2.test.ts` (S1-S5, S10,
// i15) and `test/m2-reach.test.ts` (S6, S8, the restart and the night queue). The executor is a
// scripted event stream (`startTask` is injected), the launch only records, the checks are a fake
// runner: no child is spawned, no provider is reached and no repository is touched.

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
export { outputText } from "../src/agent/conversation-fixture";
import { Approvals } from "../src/agent/approvals";
import { Questions } from "../src/agent/questions";
import type { RunTaskDeps } from "../src/agent/run-task";
import { SqliteTaskController, type LaunchedTask } from "../src/agent/tasks";
import type { ExecutorKind } from "../src/executor";
import type { StartTaskParams, TaskEvent, TaskHandle } from "../src/executor/types";
import { openDb, type OpenedDb } from "../src/db/open";
import type { Notifier } from "../src/reach/notify";
import type { QuietHours } from "../src/reach/quiet";
import type { Notification } from "../src/types";

export const ROOT = "/tmp";
export const QUIET: QuietHours = { start: "23:00", end: "08:00", timeZone: "America/Toronto" };
/** 2026-11-05 19:00Z is 14:00 in Toronto: outside quiet hours. */
export const NOW = Date.parse("2026-11-05T19:00:00Z");
export const TWO_HOURS = 2 * 60 * 60 * 1000;
export const KEYS = { GEMINI_API_KEY: "gemini-test-key", FISH_AUDIO_API_KEY: "fish-test-key" };

export const context = BACKGROUND_CONTEXT;
// Only callId is read by the tools; the rest of the API belongs to the Harness.
export const api = (callId: string) => ({ callId }) as unknown as ToolExecutionApi;

/** The `start_task` arguments, as the voice model sends them. */
export const ARGS = {
  objective: "fix the failing check",
  constraints: ["no new dependencies"],
  acceptance: ["bun test passes"],
};

/** The same start as the controller takes it. */
export const START = {
  objective: ARGS.objective,
  constraints: ARGS.constraints,
  acceptance: ARGS.acceptance,
};

/** What the executor reports, as the driver sees it: events pushed, nothing spawned. */
export type Stream = { handle: TaskHandle; push(event: TaskEvent): void; end(): void };

export const stream = (calls: string[]): Stream => {
  const queue: TaskEvent[] = [];
  let wake: (() => void) | undefined;
  let finished = false;
  const handle: TaskHandle = {
    events: {
      async *[Symbol.asyncIterator]() {
        while (true) {
          const next = queue.shift();
          if (next !== undefined) {
            yield next;
            continue;
          }
          if (finished) return;
          await new Promise<void>((resolve) => {
            wake = resolve;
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
  };
  return {
    handle,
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
  };
};

/** Let real work (promise chains, database writes) run while the test clock stands still. */
export const until = async (reached: () => boolean | Promise<boolean>) => {
  for (let round = 0; round < 200; round++) {
    if (await reached()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  throw new Error("condition not reached");
};

export const setup = async (
  options: { db?: OpenedDb; /** The real notifier (r-b): `notify` writes its rows instead of its own. */ notifier?: Notifier } = {},
) => {
  const owned = options.db === undefined ? await openDb(":memory:") : undefined;
  const db = options.db ?? owned!;
  const clock = { now: NOW };
  const handles = new Map<string, TaskHandle>();
  const launched: LaunchedTask[] = [];
  const announced: Notification[] = [];
  const calls: string[] = [];
  const streams: Stream[] = [];
  const sleepers: (() => void)[] = [];

  const controller = new SqliteTaskController({
    database: db.database,
    root: ROOT,
    now: () => clock.now,
    handles,
    // What `createLaunch` does, without git: the task directory is the row's, nothing is spawned.
    launch: async (task) => {
      launched.push(task);
      await db.database.run(
        "UPDATE ha_tasks SET worktree_path = ? WHERE id = ?",
        `/tmp/demo-wt/${task.taskId}`,
        task.taskId,
      );
    },
    announce: (notification) => {
      announced.push(notification);
    },
    // With a notifier the row is the notifier's: the `ha_notifications` status machine, not this list.
    ...(options.notifier === undefined ? {} : { notifier: options.notifier }),
    // The end of a task runs the project's check argv and reads its head commit through fakes.
    run: async (argv) => ({ exitCode: 0, output: argv[0] === "git" ? "abc123\n" : "12 pass, 0 fail" }),
  });
  const approvals = new Approvals({ database: db.database, now: () => clock.now, quiet: QUIET, approvalMinutes: 120 });
  const questions = new Questions({ database: db.database, now: () => clock.now, quiet: QUIET, handles });

  /** What answers a parked `canUseTool`: the calls the owner's decision reached. */
  const handle: TaskHandle = {
    events: (async function* () {})(),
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
  };

  /** The driver's `startExecutor`: one scripted event stream per task, nothing spawned. */
  const startExecutor = (_kind: ExecutorKind, params: StartTaskParams): TaskHandle => {
    params.onSpawn?.(4242, 4242);
    const next = stream(calls);
    streams.push(next);
    return next.handle;
  };
  const deps: RunTaskDeps = {
    database: db.database,
    controller,
    approvals,
    questions,
    handles,
    now: () => clock.now,
    startExecutor,
    // Only the test wakes the driver's cap tick; no event is ever lost to this wait.
    sleep: (ms) =>
      new Promise<void>((resolve) => {
        void ms;
        sleepers.push(resolve);
      }),
    root: ROOT,
  };

  /** A task the controller started: row `starting`, revision 1, its launch recorded. */
  const started = async (requestKey = "session-1:call-1") => {
    const result = await controller.start({ requestKey, ...START });
    if ("refused" in result) throw new Error(result.refused);
    return result.taskId;
  };

  /** One approval as the executor reports it: recorded, then registered with the bridge. */
  const request = async (taskId: string, requestId = "req-1", input: unknown = { command: "bun test" }) => {
    const event = { type: "approval_request" as const, requestId, tool: "Bash", input };
    await controller.record(taskId, event);
    // As `driveTask` does: the registry is how `answer` reaches the parked handle.
    handles.set(taskId, handle);
    const prompt = await approvals.register(taskId, event, { handle });
    if (prompt === undefined) throw new Error("expected an owner approval");
    return prompt;
  };

  const taskRow = (taskId: string) =>
    db.database.get<{ state: string; revision: number }>(
      "SELECT state, revision FROM ha_tasks WHERE id = ?",
      taskId,
    );
  const events = (taskId: string) =>
    db.database.all<{ kind: string; late: number }>(
      "SELECT kind, late FROM ha_task_events WHERE task = ? ORDER BY seq",
      taskId,
    );
  const taskCount = async () =>
    (await db.database.get<{ count: number }>("SELECT COUNT(*) AS count FROM ha_tasks"))?.count ?? 0;
  const directories = async () =>
    (await db.database.get<{ count: number }>("SELECT COUNT(*) AS count FROM ha_tasks WHERE worktree_path IS NOT NULL"))
      ?.count ?? 0;

  return {
    db,
    clock,
    handles,
    launched,
    announced,
    calls,
    streams,
    deps,
    controller,
    approvals,
    questions,
    handle,
    started,
    request,
    taskRow,
    events,
    taskCount,
    directories,
    close: async () => {
      for (const wake of sleepers.splice(0)) wake();
      await owned?.close();
    },
    get stream(): Stream {
      const last = streams.at(-1);
      if (last === undefined) throw new Error("no executor started");
      return last;
    },
  };
};

export type Setup = Awaited<ReturnType<typeof setup>>;
