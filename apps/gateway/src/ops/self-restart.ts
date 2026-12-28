// The gateway keeps itself current (s-self-1): the checkout's HEAD is watched, and when it moves
// and the gateway is idle the process leaves with a non-zero code, so launchd (KeepAlive
// SuccessfulExit=false) starts the new build. The gateway never calls launchctl itself.
//
// The crash-loop guard: after three starts in ten minutes the gateway does not restart itself
// again, and the owner hears about it once.
//
// Callers: `ops/self.ts` (the wiring) and its own test. Git, the clock and the phone are seams, so
// no test reaches a repository, a timer or launchd.

import { SELF_LINES } from "../reach/self-lines";
import type { Lang } from "../voice/host-lines";
import type { Clock } from "../voice/turn";
import { systemClock } from "./health";

/** How often the checkout's HEAD is compared with the one from the start. */
const CHECK_MS = 5 * 60_000;

/** The crash-loop guard: this many starts in the window stop the self-restart. */
const START_LIMIT = 3;

/** The guard's window, in minutes. */
const WINDOW_MINUTES = 10;

/** The cause of the guard's report: the same guard says nothing again. */
const GUARD_CAUSE = "the gateway started three times in ten minutes";

/** The checkout's HEAD; undefined when git cannot say. */
export type HeadReader = () => Promise<string | undefined>;

/** The real git: one `rev-parse HEAD` in the checkout. */
export const gitHead = (dir: string): HeadReader => async () => {
  const child = Bun.spawn(["git", "rev-parse", "HEAD"], {
    cwd: dir,
    stdout: "pipe",
    stderr: "ignore",
  });
  const out = await new Response(child.stdout).text();
  return (await child.exited) === 0 ? out.trim() : undefined;
};

export function startSelfRestart(deps: {
  /** The checkout's HEAD; undefined when git cannot say. */
  head: HeadReader;
  /** Whether the gateway is idle right now. */
  idle(): Promise<boolean>;
  /** The starts of the last ten minutes, this one included. */
  starts(): number[];
  /** The owner is told once when the crash-loop guard stops the self-restart. */
  tell(cause: string, text: string): Promise<void>;
  /** The gateway leaves with this reason; launchd starts the new build. */
  exit(reason: string): void;
  /** The owner's language for the guard's line. */
  language(): Lang;
  onStage(stage: string, fields: Record<string, unknown>): void;
  clock?: Clock;
}): void {
  const clock = deps.clock ?? systemClock;
  let from: string | undefined;
  let told = false;

  // The watcher runs until the process leaves, so its timer is never cleared.
  const schedule = () => {
    clock.setTimer(() => {
      void check().catch((error) =>
        deps.onStage("self_restart_failed", {
          message: error instanceof Error ? error.message : String(error),
        }),
      );
    }, CHECK_MS);
  };

  const check = async () => {
    const to = await deps.head();
    if (to === undefined || to === from) {
      schedule();
      return;
    }
    if (!(await deps.idle())) {
      schedule();
      return;
    }
    const starts = deps.starts();
    if (starts.length >= START_LIMIT) {
      // The owner hears about the guard once; the report keeps the same cause quiet after a restart.
      if (!told) {
        told = true;
        await deps.tell(
          GUARD_CAUSE,
          SELF_LINES[deps.language()].restartBlocked(starts.length, WINDOW_MINUTES),
        );
      }
      schedule();
      return;
    }
    deps.onStage("self_restart", { from, to });
    deps.exit(`self restart to ${to}`);
  };

  void (async () => {
    from = await deps.head();
    if (from === undefined) {
      deps.onStage("self_restart_head_unknown", {});
      return;
    }
    schedule();
  })();
}
