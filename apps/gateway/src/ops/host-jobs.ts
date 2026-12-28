// Host job wiring lives here so new periodic work does not grow run.ts.
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import type { Approvals } from "../agent/approvals";
import type { Stage } from "../agent/memory";
import { resumeParkedTask, type ParkedRow, type RecoverDeps } from "../agent/recover";
import type { TaskController } from "../agent/tools";
import { config } from "../config";
import { DISTRIBUTION } from "../config/distribution";
import type { Notifier } from "../reach/notify";
import { createReminders, type Reminders } from "../reach/reminders";
import { createRoutines, type Routines } from "../reach/routines";
import type { HostJob } from "./host-tick";
import { createVerifyJob, smokeCases } from "./verify-job";

/** Build the services shared by the host tick and the reminder tools, once at startup. */
export function createHostJobs(deps: {
  database: SqliteDatabase;
  notifier?: Notifier;
  controller: Pick<TaskController, "announce">;
  onStage: Stage;
}) {
  const reminders = deps.notifier === undefined ? undefined : createReminders({
    database: deps.database,
    notifier: deps.notifier,
    now: () => Date.now(),
    timeZone: config.quietHours.timeZone,
  });
  const routines = deps.notifier === undefined ? undefined : createRoutines({
    database: deps.database,
    notifier: deps.notifier,
    now: () => Date.now(),
    timeZone: config.quietHours.timeZone,
    onStage: deps.onStage,
  });
  // s-verify-4: the gateway verifies every new build by itself. The job starts a detached verify
  // run once the build has been up ten minutes, no task is running and the day holds fewer than
  // three runs. A distribution without the `verify:real` script schedules none (k-public-seam-1).
  const verify = deps.notifier === undefined || !DISTRIBUTION.scheduleVerifyJob ? undefined : createVerifyJob({
    database: deps.database,
    notifier: deps.notifier,
    controller: deps.controller,
    cases: () => smokeCases(),
  });
  return { reminders, routines, verify };
}

/**
 * s-quota-1: the job that resumes a task parked for a usage limit. It runs in the host's 30 s loop, so the task
 * starts again by itself once the limit has reset, beside any task that runs (several tasks run at once, section
 * 2a, Executors).
 */
export function createQuotaJob(deps: RecoverDeps): { run(now: number): Promise<void> } {
  return {
    run: async (now: number) => {
      const rows = await deps.database.all<ParkedRow>(
        `SELECT * FROM ha_tasks
           WHERE state = 'needs_attention' AND resume_at IS NOT NULL AND resume_at <= ?
             AND session_id IS NOT NULL
           ORDER BY created_at, rowid`,
        now,
      );
      for (const row of rows) {
        await resumeParkedTask(deps, row, now);
      }
    },
  };
}

/** Repeated host failures use the same durable contact path as reminders. */
export function jobAlarmOf(notifier: Pick<Notifier, "enqueue">, controller: Pick<TaskController, "announce">) {
  return async (job: string, message: string) => {
    const notification = await notifier.enqueue({
      id: `n-${crypto.randomUUID()}`,
      taskId: `host:${job}`,
      revision: 0,
      kind: "reminder",
      priority: 1,
      text: `Host job ${job} failed 10 times in a row: ${message}`,
    });
    await controller.announce?.(notification);
  };
}

/** The existing loop inputs also serve tests directly; job bodies and their order live here. */
export function hostJobsOf(sources: {
  quota?: { run(now: number): Promise<unknown> };
  verify?: { run(now: number): Promise<unknown> };
  notifier?: Pick<Notifier, "expireDue" | "releaseQuiet">;
  reminders?: Pick<Reminders, "fireDue">;
  routines?: Pick<Routines, "fireDue">;
  /** The start job (k-self-1), built by `startJobOf`; pushed before the wake job. */
  start?: HostJob;
  /** The self-wake job (k-wake-1), built by `wakeJobOf`. */
  wake?: HostJob;
  dream?: HostJob;
  /** The idle-conversation note job (k-idle-1), built by `idleJobOf`; pushed after `dream`. */
  idle?: HostJob;
  /** Plan B silent compaction job (k-compactplanb-1), built by `idleCompactJobOf`; pushed after `idle`. */
  idleCompact?: HostJob;
  /** Local proactive event taps (k-taps-1), built by `createEventTapsJob`; pushed after `idle`. */
  taps?: HostJob;
  /** The friction note job (k-frictionfacts-1), built by `frictionJobOf`; pushed after `taps`. */
  friction?: HostJob;
  approvals?: Pick<Approvals, "expireDue">;
  controller: Pick<TaskController, "announce" | "notify">;
  requestGone(requestId: string): void;
}): HostJob[] {
  const { notifier, reminders, routines, approvals } = sources;
  const jobs: HostJob[] = [];
  if (notifier !== undefined) jobs.push({
    name: "notifier",
    run: async (now) => {
      await notifier.expireDue(now);
      await notifier.releaseQuiet(now);
    },
  });
  if (reminders !== undefined) jobs.push({
    name: "reminders",
    run: async () => {
      for (const notification of await reminders.fireDue()) {
        await sources.controller.announce?.(notification);
      }
    },
  });
  if (routines !== undefined) jobs.push({
    name: "routines",
    run: async () => {
      // Each due occurrence is one input row of `self` (k-self-1); delivery takes it to a turn there.
      const { notifications } = await routines.fireDue();
      for (const notification of notifications) {
        await sources.controller.announce?.(notification);
      }
    },
  });
  if (approvals !== undefined) jobs.push({
    name: "approvals",
    run: async (now) => {
      for (const expired of await approvals.expireDue(now)) {
        sources.requestGone(expired.requestId);
        if (expired.driverStops) continue;
        await sources.controller.notify?.(
          expired.taskId,
          "failed",
          `Task ${expired.taskId} needs your attention: the approval expired with no answer.`,
        );
      }
    },
  });
  if (sources.quota !== undefined) jobs.push({ name: "quota", run: (now) => sources.quota!.run(now) });
  // The gateway's own verify run (s-verify-4): it starts a detached child, so the tick is quick.
  if (sources.verify !== undefined) jobs.push({ name: "verify", run: (now) => sources.verify!.run(now) });
  // The start and self-wake jobs (k-self-1, k-wake-1): every guard lives inside each, so this is only the push.
  if (sources.start !== undefined) jobs.push(sources.start);
  if (sources.wake !== undefined) jobs.push(sources.wake);
  if (sources.dream !== undefined) jobs.push(sources.dream);
  if (sources.idle !== undefined) jobs.push(sources.idle);
  if (sources.idleCompact !== undefined) jobs.push(sources.idleCompact);
  if (sources.taps !== undefined) jobs.push(sources.taps);
  if (sources.friction !== undefined) jobs.push(sources.friction);
  return jobs;
}
