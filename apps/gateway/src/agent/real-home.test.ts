// Purpose: one real task in the agent home (s-real-1, s-done-2, r-home-1): the task runs in the
// directory start_task named inside the home, with no worktree and no branch, and the executor (fake
// here) writes there. The host runs no check at the end: the task completes `unchecked` and the owner
// hears the executor's result alone. Only a temporary home is touched.

import { expect, test } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../db/open";
import type { QuietHours } from "../reach/quiet";
import type { ExecutorKind } from "../executor";
import type { TaskEvent, TaskHandle } from "../executor/types";
import { Approvals } from "./approvals";
import { createExecTask, createLaunch } from "./exec-task";
import { Questions } from "./questions";
import { driveTask, type RunTaskDeps } from "./run-task";
import { SqliteTaskController, type LaunchTask } from "./tasks";

const QUIET: QuietHours = { start: "23:00", end: "08:00", timeZone: "America/Toronto" };
const NOW = 1_700_000_000_000;

/**
 * The executor, faked: it writes the files it was asked to write into the task's own directory
 * and reports the result. Nothing else is spawned.
 */
const fakeExecutor = (files: { path: string; text: string }[], cwd: string): TaskHandle => ({
  events: (async function* (): AsyncGenerator<TaskEvent> {
    yield { type: "init", sessionId: "session-1" };
    for (const file of files) {
      mkdirSync(join(cwd, file.path.split("/").slice(0, -1).join("/")), { recursive: true });
      writeFileSync(join(cwd, file.path), file.text);
    }
    yield { type: "result", ok: true, text: "wrote the files", costUsd: 0 };
  })(),
  steer: async () => {},
  cancel: async () => {},
  answer: () => {},
  sessionId: "session-1",
});

type Harness = {
  controller: SqliteTaskController;
  deps: RunTaskDeps;
  /** The row of the task, with the check columns. */
  row(taskId: string): Promise<
    | {
        state: string;
        acceptance_state: string;
        worktree_path: string | null;
        check_exit_code: number | null;
        check_output_tail: string | null;
      }
    | undefined
  >;
  /** The text of the one notification the task wrote. */
  notification(taskId: string): Promise<string | undefined>;
  close(): Promise<void>;
};

/** The controller, the driver and the launch: the real ones, in the agent home `root`. */
const setup = async (options: { root: string; files?: { path: string; text: string }[] }): Promise<Harness> => {
  const db = await openDb(":memory:");
  const handles = new Map<string, TaskHandle>();
  const approvals = new Approvals({ database: db.database, now: () => NOW, quiet: QUIET, approvalMinutes: 120 });
  let launchImpl: LaunchTask = async () => {};
  const controller = new SqliteTaskController({
    database: db.database,
    root: options.root,
    now: () => NOW,
    handles,
    launch: (task, api) => launchImpl(task, api),
  });
  const deps: RunTaskDeps = {
    database: db.database,
    controller,
    approvals,
    questions: new Questions({ database: db.database, now: () => NOW, quiet: QUIET, handles }),
    handles,
    startExecutor: (_kind: ExecutorKind, params) => fakeExecutor(options.files ?? [], params.cwd),
    now: () => NOW,
    sleep: () => new Promise<void>(() => {}),
    root: options.root,
  };
  const api = { createTask: async () => 1 } as unknown as Pick<ToolExecutionApi, "createTask">;
  launchImpl = createLaunch(
    { database: db.database, controller, execTask: createExecTask(deps), context: BACKGROUND_CONTEXT },
    api,
  );
  const row = (taskId: string) =>
    db.database.get<{
      state: string;
      acceptance_state: string;
      worktree_path: string | null;
      check_exit_code: number | null;
      check_output_tail: string | null;
    }>("SELECT state, acceptance_state, worktree_path, check_exit_code, check_output_tail FROM ha_tasks WHERE id = ?", taskId);
  const notification = async (taskId: string) => {
    const found = await db.database.get<{ payload: string }>(
      "SELECT payload FROM ha_notifications WHERE task = ? ORDER BY rowid DESC LIMIT 1",
      taskId,
    );
    return found === undefined ? undefined : (JSON.parse(found.payload) as { text?: string }).text;
  };
  return {
    controller,
    deps,
    row,
    notification,
    close: () => db.close(),
  };
};

/** Start the task, let the driver run it to its end, and return its id. */
const runTask = async (h: Harness, cwd: string): Promise<string> => {
  const started = await h.controller.start({
    requestKey: "session-1:call-1",
    cwd,
    objective: "add a test",
    constraints: [],
    acceptance: ["bun test passes"],
  });
  if ("refused" in started) throw new Error(started.refused);
  await driveTask(h.deps, started.taskId);
  return started.taskId;
};

test("a task runs in the directory it named inside the agent home; nothing runs at finish", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ha-home-")));
  mkdirSync(join(root, "project"));
  const h = await setup({
    root,
    // A suite that would fail: had a host check run, the task could not end completed and unchecked.
    files: [{ path: "tests/smoke.test.ts", text: 'import { expect, test } from "bun:test";\ntest("one", () => { expect(1).toBe(2); });\n' }],
  });
  try {
    const taskId = await runTask(h, "project");
    const row = await h.row(taskId);

    // The task's directory is the one it named, in place: the file the executor wrote is there.
    expect(row?.worktree_path).toBe(join(root, "project"));
    expect(readFileSync(join(root, "project", "tests/smoke.test.ts"), "utf8")).toContain('test("one"');

    // No host check ran at finish (s-done-2): the failing suite was never executed, the row is the
    // honest `unchecked` with no exit code and no output tail, and the notification is the
    // executor's result alone.
    expect(row?.state).toBe("completed");
    expect(row?.acceptance_state).toBe("unchecked");
    expect(row?.check_exit_code).toBeNull();
    expect(row?.check_output_tail).toBeNull();
    expect(await h.notification(taskId)).toBe("wrote the files.");
  } finally {
    await h.close();
    rmSync(root, { recursive: true, force: true });
  }
});
