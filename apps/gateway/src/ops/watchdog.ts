import type { Clock } from "../voice/turn";
import { WEDGED } from "./exit-codes";
import { systemClock, type ProbeResult } from "./health";

/** s-guard-1: this many consecutive unknown rounds count as one failure. A probe that cannot say
 * (`unknown`) is not nothing — the task-start preflight (run.ts) already refuses starts on it — so
 * the strikes add up too, only slower: three unknown rounds are one failure, nine exit. */
const UNKNOWN_ROUNDS_PER_FAILURE = 3;

/** Caller: run.ts. Three failed rounds exit; three consecutive unknown rounds count as one failure. */
export function startWatchdog(deps: {
  probe(): Promise<ProbeResult[]>;
  /** Each round's reap (s-reap-1): kill an executor group that outlived its terminal task. */
  reap?(): void | Promise<void>;
  exit(names: string[], code: number): void;
  onStage(stage: string, fields: Record<string, unknown>): void;
  clock?: Clock;
}): () => void {
  const clock = deps.clock ?? systemClock;
  let failures = 0;
  let unknownRounds = 0;
  let stopped = false;
  const tick = async () => {
    // Every round reaps too (s-reap-1): an executor group must not outlive its terminal task.
    await deps.reap?.();
    const results = await deps.probe();
    if (stopped) return;
    let names = results.filter((result) => result.status === "failed").map((result) => result.name);
    if (names.length > 0) {
      failures++;
      unknownRounds = 0;
    } else if (results.every((result) => result.status === "ok")) {
      failures = 0;
      unknownRounds = 0;
    } else {
      // Neither failed nor all ok: some probe said `unknown`. Consecutive such rounds add up to
      // one failure (s-guard-1); any failed or fully-ok round starts the count over.
      unknownRounds++;
      if (unknownRounds === UNKNOWN_ROUNDS_PER_FAILURE) {
        unknownRounds = 0;
        failures++;
        names = results.filter((result) => result.status === "unknown").map((result) => result.name);
      }
    }
    if (failures === 3) {
      deps.onStage("watchdog_exit", { probes: names });
      deps.exit(names, WEDGED);
      return;
    }
    timer = clock.setTimer(() => void tick(), 30_000);
  };
  let timer = clock.setTimer(() => void tick(), 30_000);
  return () => {
    stopped = true;
    clock.clearTimer(timer);
  };
}

/** Caller: run.ts at entry; the live gateway disarms this when its heartbeat starts. */
export function startStartupWatchdog(deps: {
  exit(code: number): void;
  clock?: Clock;
}): () => void {
  const clock = deps.clock ?? systemClock;
  const timer = clock.setTimer(() => deps.exit(WEDGED), 300_000);
  return () => clock.clearTimer(timer);
}
