// The end of a task (s-done-2): `finish` runs no project check — the executor verifies its own
// work, the row records `unchecked` with no verification json, exit code or output tail, and the
// notification is the executor's result text; `record`+`finish` is the
// pair `run-task.ts` drives. The message is the owner's own language — the result text plus fixed
// lines, no uuid and no English frame (s-done-1). Caller: `bun test`. The database is in memory;
// the runner is a fake, so no check runs.

import { expect, test } from "bun:test";
import { openDb } from "../db/open";
import { createNotifier } from "../reach/notify";
import type { QuietHours } from "../reach/quiet";
import type { Notification } from "../types";
import type { TaskEvent, TaskHandle } from "../executor/types";
import type { ExecutorKind } from "../executor";
import { Approvals } from "./approvals";
import type { CommandRunner } from "./checks";
import { Questions } from "./questions";
import { driveTask, type RunTaskDeps } from "./run-task";
import { SqliteTaskController } from "./tasks";

const ROOT = "/tmp";
const QUIET: QuietHours = { start: "23:00", end: "08:00", timeZone: "America/Toronto" };
const NOW = 1_700_000_000_000;

type NotificationRow = {
  id: string;
  task: string;
  revision: number;
  kind: string;
  priority: number;
  payload: string;
  status: string;
};

const setup = async (
  options: {
    run?: CommandRunner;
    language?: () => "zh" | "en";
  } = {},
) => {
  const db = await openDb(":memory:");
  const announced: Notification[] = [];
  const controller = new SqliteTaskController({
    database: db.database,
    root: ROOT,
    now: () => NOW,
    launch: async (task) => {
      // What `createLaunch` stores on the row, without git.
      await db.database.run(
        "UPDATE ha_tasks SET worktree_path = ? WHERE id = ?",
        `/tmp/demo-wt/${task.taskId}`,
        task.taskId,
      );
    },
    announce: (notification) => {
      announced.push(notification);
    },
    // Nothing at finish runs a command (s-done-2); a test still passes a fake so a regression that
    // spawns one fails here instead of running a real argv.
    run: options.run ?? (async () => ({ exitCode: 0, output: "" })),
    ...(options.language === undefined ? {} : { language: options.language }),
  });

  const startedTask = async () => {
    const result = await controller.start({
      requestKey: "session-1:call-1",
      objective: "fix the failing check",
      constraints: [],
      acceptance: ["bun test passes"],
    });
    if ("refused" in result) throw new Error(result.refused);
    return result.taskId;
  };

  /** A task the executor took: `running`, revision 2, its session stored. */
  const running = async () => {
    const taskId = await startedTask();
    await controller.record(taskId, { type: "init", sessionId: "session-1" });
    return taskId;
  };

  const taskRow = (taskId: string) =>
    db.database.get<{
      state: string;
      acceptance_state: string;
      verification_json: string | null;
      check_exit_code: number | null;
      check_output_tail: string | null;
    }>("SELECT * FROM ha_tasks WHERE id = ?", taskId);
  const notifications = (taskId: string) =>
    db.database.all<NotificationRow>(
      "SELECT * FROM ha_notifications WHERE task = ? ORDER BY created_at, rowid",
      taskId,
    );
  const artifacts = (taskId: string) =>
    db.database.all<{ id: string; kind: string; url: string; pid: number | null }>(
      "SELECT id, kind, url, pid FROM ha_artifacts WHERE task = ?",
      taskId,
    );

  return { db, controller, announced, startedTask, running, taskRow, notifications, artifacts };
};

type Setup = Awaited<ReturnType<typeof setup>>;

const settle = async (rounds = 1) => {
  for (let index = 0; index < rounds; index++) await new Promise<void>((resolve) => setTimeout(resolve, 0));
};

const until = async (reached: () => boolean | Promise<boolean>) => {
  for (let round = 0; round < 200; round++) {
    if (await reached()) return;
    await settle();
  }
  throw new Error("condition not reached");
};

/** Record the ok result and finish, the way `driveTask` does it: event first, then the end. */
const complete = async (s: Setup, taskId: string, text = "one test fixed") => {
  const result = { type: "result" as const, ok: true, text, costUsd: 0.02 };
  await s.controller.record(taskId, result);
  await s.controller.finish(taskId, result);
};

test("a task runs nothing at finish: unchecked, no check line, no preview, one completed", async () => {
  const seen: string[][] = [];
  const s = await setup({
    run: async (argv) => {
      seen.push(argv);
      return { exitCode: 0, output: "" };
    },
  });
  const taskId = await s.running();

  await complete(s, taskId);
  // Nothing reached a runner: no host check runs at finish (s-done-2).
  expect(seen).toEqual([]);

  expect(await s.taskRow(taskId)).toMatchObject({
    state: "completed",
    acceptance_state: "unchecked",
    verification_json: null,
    check_exit_code: null,
    check_output_tail: null,
  });
  expect(await s.artifacts(taskId)).toEqual([]);

  const rows = await s.notifications(taskId);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ kind: "completed", priority: 2, status: "pending", revision: 3 });
  expect(s.announced).toHaveLength(1);
  expect(s.announced[0]).toMatchObject({ id: rows[0]?.id, taskId, kind: "completed" });
  // The owner hears the executor's result alone (s-done-2): no check line.
  expect(s.announced[0]?.text).toBe("one test fixed.");
  expect(s.announced[0]?.text).not.toContain("check");
  // No uuid and no English "Task … finished:" frame: the message is the owner's own (s-done-1).
  expect(s.announced[0]?.text).not.toContain(taskId);
  // The payload is the whole notification, which is what m2-reach speaks.
  expect(JSON.parse(rows[0]?.payload ?? "{}")).toEqual(s.announced[0] as Notification);
});

test("a FILE line in the result is never in the notification text (s-tg-9)", async () => {
  const s = await setup();
  const taskId = await s.running();
  await complete(s, taskId, "one test fixed\nFILE: out/report.md");
  expect(s.announced[0]?.text).toBe("one test fixed.");
});

test("a result that already ends in sentence punctuation gets no extra period (s-done-1)", async () => {
  const s = await setup();
  const taskId = await s.running();
  await complete(s, taskId, "一个测试修好了。");

  expect(s.announced[0]?.text).toBe("一个测试修好了。");
});

test("a late result after a cancel creates no notification", async () => {
  const s = await setup();
  const taskId = await s.running();
  expect(await s.controller.cancel(taskId, "the owner stopped it")).toBe("cancel_requested");

  // The executor's final result confirms the cancel; it is a late event (S4).
  await complete(s, taskId);

  expect(await s.taskRow(taskId)).toMatchObject({ state: "cancelled" });
  expect(await s.notifications(taskId)).toEqual([]);
  expect(s.announced).toEqual([]);
});

test("a failed result says failed", async () => {
  const s = await setup();
  const taskId = await s.running();
  const result = { type: "result" as const, ok: false, text: "the build broke", costUsd: 0 };
  await s.controller.record(taskId, result);
  await s.controller.finish(taskId, result);

  expect(await s.taskRow(taskId)).toMatchObject({
    state: "failed",
    acceptance_state: "unchecked",
    verification_json: null,
    check_exit_code: null,
    check_output_tail: null,
  });
  const rows = await s.notifications(taskId);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ kind: "failed", priority: 1 });
  expect(s.announced[0]?.text).toBe("the build broke.");
  expect(s.announced[0]?.text).not.toContain(taskId);
});

test("a failed result is the owner's own text in either language, with no frame", async () => {
  const zh = await setup({ language: () => "zh" });
  const zhTask = await zh.running();
  const broke = { type: "result" as const, ok: false, text: "构建挂了。", costUsd: 0 };
  await zh.controller.record(zhTask, broke);
  await zh.controller.finish(zhTask, broke);

  const zhRows = await zh.notifications(zhTask);
  expect(zhRows).toHaveLength(1);
  expect(zhRows[0]).toMatchObject({ kind: "failed", priority: 1 });
  // The result text is the whole message (s-done-1): no uuid, no English "Task … failed:" frame.
  expect(zh.announced[0]?.text).toBe("构建挂了。");
  expect(zh.announced[0]?.text).not.toContain(zhTask);
  expect(zh.announced[0]?.text).not.toContain("failed");

  const en = await setup();
  const enTask = await en.running();
  const crashed = { type: "result" as const, ok: false, text: "the build broke", costUsd: 0 };
  await en.controller.record(enTask, crashed);
  await en.controller.finish(enTask, crashed);

  const enRows = await en.notifications(enTask);
  expect(enRows[0]).toMatchObject({ kind: "failed", priority: 1 });
  expect(en.announced[0]?.text).toBe("the build broke.");
  expect(en.announced[0]?.text).not.toContain(enTask);
});

test("artifact rejects an unknown id or another task's", async () => {
  const s = await setup();
  const taskId = await s.running();
  await complete(s, taskId);

  expect(await s.controller.artifact(taskId, "preview")).toEqual({ rejected: "unknown" });
  expect(await s.controller.artifact(taskId, "diff")).toEqual({ rejected: "unknown" });
  expect(await s.controller.artifact("another-task", "preview")).toEqual({ rejected: "unknown" });
});

test("an approval request writes an approval_needed notification with its request id", async () => {
  const db = await openDb(":memory:");
  const handles = new Map<string, TaskHandle>();
  const announced: Notification[] = [];
  const controller = new SqliteTaskController({
    database: db.database,
    root: ROOT,
    now: () => NOW,
    handles,
    launch: async (task) => {
      await db.database.run(
        "UPDATE ha_tasks SET worktree_path = ? WHERE id = ?",
        `/tmp/demo-wt/${task.taskId}`,
        task.taskId,
      );
    },
    announce: (notification) => {
      announced.push(notification);
    },
  });
  const approvals = new Approvals({ database: db.database, now: () => NOW, quiet: QUIET, approvalMinutes: 120 });

  // The executor's stream, pushed by the test: one approval, then the ok result that ends the task.
  const queue: TaskEvent[] = [];
  let wake: (() => void) | undefined;
  const handle: TaskHandle = {
    events: {
      async *[Symbol.asyncIterator]() {
        while (true) {
          const next = queue.shift();
          if (next !== undefined) {
            yield next;
            continue;
          }
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      },
    },
    steer: async () => {},
    cancel: async () => {},
    answer: () => {},
    sessionId: undefined,
  };
  const push = (event: TaskEvent) => {
    queue.push(event);
    wake?.();
    wake = undefined;
  };
  const deps: RunTaskDeps = {
    database: db.database,
    controller,
    approvals,
    questions: new Questions({ database: db.database, now: () => NOW, quiet: QUIET, handles }),
    handles,
    startExecutor: (_kind: ExecutorKind, _params: unknown) => handle,
    now: () => NOW,
    sleep: () => new Promise<void>(() => {}),
    root: ROOT,
  };

  const result = await controller.start({
    requestKey: "session-1:call-1",
    objective: "fix the failing check",
    constraints: [],
    acceptance: ["bun test passes"],
  });
  if ("refused" in result) throw new Error(result.refused);
  const taskId = result.taskId;
  const drive = driveTask(deps, taskId);
  await until(() => handles.has(taskId));

  push({ type: "init", sessionId: "session-1" });
  push({ type: "approval_request", requestId: "req-1", tool: "Bash", input: { command: "bun test" } });
  await until(async () => (await controller.view(taskId))?.state === "waiting_user");

  const rows = await db.database.all<NotificationRow>(
    "SELECT * FROM ha_notifications WHERE task = ? ORDER BY rowid",
    taskId,
  );
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ kind: "approval_needed", priority: 1, revision: 3 });
  expect(JSON.parse(rows[0]?.payload ?? "{}")).toMatchObject({ requestId: "req-1", taskId });
  expect(announced[0]).toMatchObject({ kind: "approval_needed", requestId: "req-1" });
  expect(announced[0]?.text).toContain("needs your approval for Bash");

  push({ type: "result", ok: true, text: "done", costUsd: 0 });
  await drive;
  await db.close();
});

// evo-review-fixes: a notice for a request that already ended is never written or announced.
test.each([true, false])("a question or approval notice for an ended request writes nothing (notifier: %p)", async (withNotifier) => {
  const db = await openDb(":memory:");
  const announced: Notification[] = [];
  const controller = new SqliteTaskController({
    database: db.database,
    root: ROOT,
    now: () => NOW,
    launch: async () => {},
    announce: (notification) => {
      announced.push(notification);
    },
    ...(withNotifier ? { notifier: createNotifier({ database: db.database, now: () => NOW, quiet: QUIET }) } : {}),
  });
  const started = await controller.start({ requestKey: "session-1:call-1", objective: "fix", constraints: [], acceptance: [] });
  if ("refused" in started) throw new Error(started.refused);
  const request = (id: string, kind: string, status: string) =>
    db.database.run(
      `INSERT INTO ha_requests
        (id, task, kind, task_revision, tool, input_redacted, action_digest, spoken_prompt, status, expires_at, created_at)
       VALUES (?, ?, ?, 1, NULL, '[]', ?, 'ask', ?, ?, ?)`,
      id, started.taskId, kind, "0".repeat(64), status, NOW + 60_000, NOW,
    );
  const rows = () => db.database.all<{ kind: string }>("SELECT kind FROM ha_notifications");
  await request("q-gone", "question", "answered");
  await request("a-gone", "approval", "denied");
  expect(await controller.notify(started.taskId, "question", "which one?", "q-gone")).toBeUndefined();
  expect(await controller.notify(started.taskId, "approval_needed", "may I?", "a-gone")).toBeUndefined();
  expect(await rows()).toEqual([]);
  expect(announced).toEqual([]);

  // A pending request, and a notice with no request, are written and announced as before.
  await request("q-open", "question", "pending");
  const made = await controller.notify(started.taskId, "question", "which one?", "q-open");
  expect(made).toMatchObject({ kind: "question", requestId: "q-open" });
  expect(await controller.notify(started.taskId, "failed", "it broke")).toBeDefined();
  expect((await rows()).map((row) => row.kind).sort()).toEqual(["failed", "question"]);
  expect(announced).toHaveLength(2);
  await db.close();
});
