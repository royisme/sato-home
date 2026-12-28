// The Pi Durable half of the task layer (split from run-task.ts at the 500-line limit,
// s-guard-1): the `ha.exec` task definition and the controller's `launch`. The driver itself —
// plain async code a test scripts through fake executor events — stays in run-task.ts; this file
// only wraps it: `createExecTask` is the durable task m2-g wires into the registry, `createLaunch`
// is what `SqliteTaskController.start` calls to record the task's directory and create that task.
//
// Who imports this: real-tasks.ts (both halves) and the run-task tests. Nothing here imports
// run-task.ts back beyond `driveTask` and the deps types.

import type { Context } from "@earendil-works/chord/context";
import { defineTask } from "@earendil-works/pi-durable";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { driveTask, messageOf, type RunTaskDeps } from "./run-task";
import type { LaunchTask, SqliteTaskController } from "./tasks";

/**
 * The `ha.exec` task: one phase that drives the executor. Its own durable outcome is terminal as soon
 * as the session is over; what the task accomplished is in `ha_tasks`, which the voice side reads.
 */
export function createExecTask(deps: RunTaskDeps) {
  return defineTask<{ taskId: string }, { phase: "run" }, null>({
    name: "ha.exec",
    version: 1,
    initial: () => ({ phase: "run" }),
    phases: {
      run: async (task, runtime, ctx) => {
        await driveTask(deps, task.input.taskId);
        await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx);
      },
    },
    abort: (_task, runtime, ctx) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
  });
}

export type ExecTask = ReturnType<typeof createExecTask>;

export type LaunchDeps = {
  database: SqliteDatabase;
  controller: SqliteTaskController;
  /** The same definition m2-g installs in the registry: `api.createTask` resolves it by name. */
  execTask: ExecTask;
  /** The tool call's context; Pi Durable creates the background task on it. */
  context: Context;
};

/**
 * `launch` for the controller: the task's directory first (the executor runs in it), then the
 * background task that drives it. A launch that throws fails the row instead of leaving it `starting`
 * and blocking every later task (issue i29), and the error still reaches `start`. The host makes no
 * branch and records no base commit: whether to use git is the agent's own choice.
 */
export function createLaunch(
  deps: LaunchDeps,
  api: Pick<ToolExecutionApi, "createTask">,
): LaunchTask {
  return async (task) => {
    try {
      await deps.database.run(
        "UPDATE ha_tasks SET worktree_path = ?, base_commit = NULL WHERE id = ?",
        task.cwd,
        task.taskId,
      );
      await api.createTask(
        deps.execTask,
        { taskId: task.taskId },
        { ownership: { kind: "conversation" }, background: true },
        deps.context,
      );
    } catch (error) {
      // The row is `starting` already: a failed result is what the state machine turns into `failed`.
      await deps.controller.record(task.taskId, { type: "result", ok: false, text: messageOf(error), costUsd: 0 });
      throw error;
    }
  };
}
