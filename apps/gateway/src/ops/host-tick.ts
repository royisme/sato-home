// One host timer; job failures do not skip the jobs after them. Caller: voice-loop.ts.
import { join } from "node:path";
import type { Clock } from "../voice/turn";
import { noteDate, type Stage } from "../agent/memory";
import { homeDir, writeAtomic } from "../config/store";
import { systemClock } from "./health";
import { createStageLog } from "./log";

export type HostJob = { name: string; run(now: number): void | Promise<unknown> };

type JobStatus = { okAt?: number; failedAt?: number; failures: number; message?: string };

export function startHostTick(deps: {
  jobs: HostJob[];
  clock?: Clock;
  onStage?: Stage;
  write?: typeof writeAtomic;
  alarm?(job: string, message: string): void | Promise<unknown>;
}): () => void {
  const clock = deps.clock ?? systemClock;
  const stage = deps.onStage ?? createStageLog("ops/host-tick.ts");
  const write = deps.write ?? writeAtomic;
  const file = join(homeDir(), "tick.json");
  const jobs: Record<string, JobStatus> = {};
  const alarmDays = new Map<string, string>();
  let running = false;
  const run = async () => {
    running = true;
    const now = clock.now();
    try {
      for (const job of deps.jobs) {
        const status = jobs[job.name] ??= { failures: 0 };
        try {
          await job.run(now);
          status.okAt = now;
          status.failures = 0;
          delete status.message;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          status.failedAt = now;
          status.failures++;
          status.message = message;
          stage("job_failed", { job: job.name, message });
          const day = noteDate(new Date(now));
          if (status.failures >= 10 && alarmDays.get(job.name) !== day) {
            alarmDays.set(job.name, day);
            await deps.alarm?.(job.name, message);
          }
        }
      }
      write(file, JSON.stringify({ at: now, jobs }));
    } finally {
      running = false;
    }
  };
  const tick = () => {
    if (running) stage("tick_overrun");
    else void run().catch((error) => stage("tick_failed", { message: error instanceof Error ? error.message : String(error) }));
    timer = clock.setTimer(tick, 30_000);
  };
  let timer = deps.jobs.length === 0 ? undefined : clock.setTimer(tick, 30_000);
  return () => {
    if (timer !== undefined) clock.clearTimer(timer);
  };
}
