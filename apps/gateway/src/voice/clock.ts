// The time seam: the current instant and timers, injected so tests do not wait on a real clock.
// Moved out of `voice/turn.ts` (k-bargein-1), which re-exports `Clock` so every importer keeps
// `./voice/turn`; the Turn, the scheduler, the oral-approval window and `ops/` read time through it.

/** Time and timers, injected so tests do not wait on a real clock. */
export type Clock = {
  now(): number;
  setTimer(callback: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
};

/** The real clock: `Date.now` and `setTimeout`. */
export const systemClock: Clock = {
  now: () => Date.now(),
  setTimer: (callback, ms) => setTimeout(callback, ms),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};
