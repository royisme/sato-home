// The real task side, moved out of `main.ts`: `createRealTasks` builds the
// SQLite controller over `ha_tasks`, its approvals bridge and the `ha.exec` background task, plus
// the durable notification rows the contact task speaks through (r-b) and the presence signals
// that say whether it may.
// Who calls it: `run.ts` (the entry); this file imports only `agent/`, `executor` and `config`
// modules — nothing imports it back except `run.ts`.

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { Approvals } from "./agent/approvals";
import { createExecTask, createLaunch, type ExecTask } from "./agent/exec-task";
import { Questions } from "./agent/questions";
import { type RunTaskDeps } from "./agent/run-task";
import type { TaskModels } from "./agent/model-choice";
import { SqliteTaskController } from "./agent/tasks";
import type { StartApi } from "./agent/tools";
import type { TaskHandle } from "./executor/types";
import { config } from "./config";
import { startExecutor } from "./executor";
import { createNotifier, type Notifier } from "./reach/notify";
import { createPresence, type Presence } from "./reach/presence";

/** The real task side: the SQLite controller, its approvals and questions bridges and the `ha.exec` task. */
export type RealTasks = {
  controller: SqliteTaskController;
  approvals: Approvals;
  /** The question bridge (s-ask-2): one row per ask_owner question, one card, one tap. */
  questions: Questions;
  execTask: ExecTask;
  /** The durable notification rows the contact task speaks (r-b). */
  notifier: Notifier;
  /** Whether the owner is there: the page's state and the owner's speech (r-b). */
  presence: Presence;
  /**
   * The same deps `driveTask` drives with: the restart pass (`recoverTasks`) resumes a stored
   * session through them, so a restart and a start run the executor the same way (c-b).
   */
  deps: RunTaskDeps;
};

/** `start_task` is the only caller of a real launch, and that call always carries its own api. */
function toolCallApi(api: StartApi | undefined): StartApi {
  if (api === undefined) throw new Error("the real launch is reached only from start_task");
  return api;
}

/**
 * What `run()` installs when the owner's projects exist: one controller over `ha_tasks`, the
 * approvals bridge, and the background task that drives the executor. Each reads the others only
 * once a task starts, so the three are built in one pass.
 */
export function createRealTasks(
  database: SqliteDatabase,
  options: {
    models?: TaskModels;
    /** The task preflight: `undefined` means ready, a string is the cause in plain words (s-quiet-1). */
    health?: () => Promise<string | undefined>;
    approvalMinutes: number;
    /** One audit line on the stage channel (s-sbx-2): what happened to a write grant. */
    onStage?(stage: string, fields?: Record<string, unknown>): void;
  } = {
    approvalMinutes: config.caps.approvalMinutes,
  },
): RealTasks {
  const { health } = options;
  const now = () => Date.now();
  const handles = new Map<string, TaskHandle>();
  const approvals = new Approvals({
    database,
    now,
    quiet: config.quietHours,
    approvalMinutes: options.approvalMinutes,
    language: () => config.language,
    handles,
    root: config.workspace.root,
    // A question that runs out cancels itself through the live handle (s-ask-2).
    onQuestionExpired: (requestId, taskId) => handles.get(taskId)?.choose?.(requestId, undefined),
    ...(options.onStage === undefined ? {} : { onStage: options.onStage }),
  });
  // The rows the contact task speaks, and the signals that say whether it may (r-b).
  const notifier = createNotifier({ database, now, quiet: config.quietHours });
  // The question bridge (s-ask-2): one row per ask_owner question, one card, one tap. It knows
  // the notifier (s-ask-3): an answered question's notification row is acknowledged.
  const questions = new Questions({ database, now, quiet: config.quietHours, handles, notifier });
  const presence = createPresence({ now });
  const controller = new SqliteTaskController({
    database,
    root: config.workspace.root,
    ...(health === undefined ? {} : { health }),
    now,
    handles,
    language: () => config.language,
    ...(options.onStage === undefined ? {} : { onStage: options.onStage }),
    // The notifications are the notifier's rows: it merges them, queues them at night and gives
    // them their priority (r-b).
    notifier,
    // The launch needs the exec task and this controller; both are read when a task starts.
    launch: (task, api) => {
      // Before the background task exists, so its first look at the model finds this one.
      if (task.model !== undefined) options.models?.remember(task.taskId, task.model);
      return createLaunch(
        { database, controller, execTask, context: BACKGROUND_CONTEXT },
        toolCallApi(api),
      )(task);
    },
  });
  const deps: RunTaskDeps = {
    database,
    controller,
    approvals,
    questions,
    handles,
    now,
    root: config.workspace.root,
    // The row names the backend (`ha_tasks.executor`); this is the one selector that builds it.
    startExecutor,
    language: () => config.language,
    ...(options.onStage === undefined ? {} : { onStage: options.onStage }),
    ...(options.models === undefined ? {} : { executorModel: (taskId: string) => options.models!.modelFor(taskId) }),
    sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  };
  const execTask = createExecTask(deps);
  return { controller, approvals, questions, execTask, notifier, presence, deps };
}
