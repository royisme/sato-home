// Counts 10 s media feed send windows, inter-send gaps, and event-loop lag for `media-output.ts` (d-feedgap-1).
// Callers: `channels/voice/media-output.ts` and `channels/voice/feed-meter.test.ts`.

/** Duration in milliseconds after which a send closes and emits one feed window. */
export const FEED_WINDOW_MS = 10_000;
/** Inter-send gap threshold in milliseconds counted in `gapsOver40`. */
export const LATE_GAP_MS = 40;

export type FeedWindow = {
  windowMs: number;
  frames: number;
  audioMs: number;
  maxGapMs: number;
  gapsOver40: number;
  loopLagMs: number;
};

export type FeedMeter = {
  sent(at: number, audioMs: number): FeedWindow | undefined;
  pause(): void;
  lag(ms: number): void;
  end(at: number): FeedWindow | undefined;
};

/** Tracks per-window send timing and event-loop lag across an active media sound. */
export function createFeedMeter(): FeedMeter {
  let startAt: number | undefined;
  let lastAt: number | undefined;
  let frames = 0;
  let totalAudioMs = 0;
  let maxGapMs = 0;
  let gapsOver40 = 0;
  let loopLagMs = 0;

  const resetCounters = (): void => {
    frames = 0;
    totalAudioMs = 0;
    maxGapMs = 0;
    gapsOver40 = 0;
    loopLagMs = 0;
  };

  const snapshot = (at: number): FeedWindow => ({
    windowMs: Math.round(Math.max(0, at - (startAt ?? at))),
    frames,
    audioMs: Math.round(totalAudioMs),
    maxGapMs: Math.round(maxGapMs),
    gapsOver40,
    loopLagMs: Math.round(loopLagMs),
  });

  return {
    sent(at: number, audioMs: number): FeedWindow | undefined {
      if (startAt === undefined) {
        startAt = at;
      }
      if (lastAt !== undefined) {
        const gap = Math.max(0, at - lastAt);
        if (gap > maxGapMs) maxGapMs = gap;
        if (gap > LATE_GAP_MS) gapsOver40 += 1;
      }
      lastAt = at;
      frames += 1;
      totalAudioMs += audioMs;

      if (at - startAt >= FEED_WINDOW_MS) {
        const closed = snapshot(at);
        // Keep `lastAt` across windows so the first send of the next window still measures its gap.
        startAt = at;
        resetCounters();
        return closed;
      }
      return undefined;
    },

    pause(): void {
      lastAt = undefined;
    },

    lag(ms: number): void {
      const value = ms > 0 ? ms : 0;
      if (value > loopLagMs) loopLagMs = value;
    },

    end(at: number): FeedWindow | undefined {
      if (startAt === undefined || frames === 0) {
        startAt = undefined;
        lastAt = undefined;
        resetCounters();
        return undefined;
      }
      const partial = snapshot(at);
      startAt = undefined;
      lastAt = undefined;
      resetCounters();
      return partial;
    },
  };
}

/** Calls `onLag` with how late each tick fired (`now - last - everyMs`); returns the stop. The timer is unref'd. */
export function startLagProbe(onLag: (ms: number) => void, everyMs = 50): () => void {
  let last = performance.now();
  let stopped = false;
  const timer = setInterval(() => {
    if (stopped) return;
    const now = performance.now();
    const lag = now - last - everyMs;
    last = now;
    onLag(lag);
  }, everyMs);
  timer.unref?.();
  return () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
  };
}
