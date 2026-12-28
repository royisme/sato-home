// Failed-auth limiter of the device listener (s-dev-1): `max` failures from one address inside
// `windowMs` block it for `blockMs`. The clock is injected, so a test needs no wait.

export type FailureLimiter = { blocked(address: string): boolean; fail(address: string): void };

export function createFailureLimiter(
  now: () => number = Date.now,
  { max = 5, windowMs = 60_000, blockMs = 60_000 } = {},
): FailureLimiter {
  const failures = new Map<string, number[]>();
  const blockedUntil = new Map<string, number>();
  return {
    blocked(address) {
      const until = blockedUntil.get(address);
      if (until === undefined) return false;
      if (now() < until) return true;
      blockedUntil.delete(address);
      return false;
    },
    fail(address) {
      const t = now();
      const recent = [...(failures.get(address) ?? []).filter((at) => t - at < windowMs), t];
      failures.set(address, recent);
      if (recent.length >= max) {
        blockedUntil.set(address, t + blockMs);
        failures.delete(address);
      }
    },
  };
}
