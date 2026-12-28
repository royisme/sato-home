// A room's watch of its device sends, for the board's `agent` standby (k-boardstandby-1): the relay of that standby
// to the K5 rule waits until 1,000 ms after the room's last send has returned (`waitForPlayout` settled), so the
// delivery reads `ended` before the standby lands, however the speech paused on the way.
//
// Callers: `channels/voice/session.ts` (one watch per room, `begin`/`end` around each port send) and
// `channels/voice/room-reports.ts` (`after` on an `agent` standby). Tests inject `timers`.

/** The quiet time after the last device send before a held `agent` standby is relayed. */
export const AGENT_STANDBY_QUIET_MS = 1000;

export type SendWatchTimers = {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
};

const DEFAULT_TIMERS: SendWatchTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export type SendWatch = {
  /** A device send starts. */
  begin(): void;
  /** A device send has returned or thrown. */
  end(): void;
  /** Runs `fn` once `AGENT_STANDBY_QUIET_MS` have passed with no send in flight; a send that begins in that time
   * restarts the wait. Returns a cancel. */
  after(fn: () => void): () => void;
};

/** Create one room's watch of device sends. */
export function createSendWatch(timers: SendWatchTimers = DEFAULT_TIMERS): SendWatch {
  let inFlight = 0;
  const waiters = new Set<{ fn: () => void; timer: unknown }>();

  const arm = (waiter: { fn: () => void; timer: unknown }) => {
    waiter.timer = timers.set(() => {
      waiter.timer = undefined;
      if (!waiters.delete(waiter)) return;
      waiter.fn();
    }, AGENT_STANDBY_QUIET_MS);
  };
  const disarm = (waiter: { timer: unknown }) => {
    if (waiter.timer !== undefined) timers.clear(waiter.timer);
    waiter.timer = undefined;
  };

  return {
    begin() {
      inFlight += 1;
      for (const waiter of waiters) disarm(waiter);
    },
    end() {
      if (inFlight === 0) return;
      inFlight -= 1;
      if (inFlight === 0) for (const waiter of waiters) arm(waiter);
    },
    after(fn) {
      const waiter = { fn, timer: undefined as unknown };
      waiters.add(waiter);
      if (inFlight === 0) arm(waiter);
      return () => {
        disarm(waiter);
        waiters.delete(waiter);
      };
    },
  };
}
