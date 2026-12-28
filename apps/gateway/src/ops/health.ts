import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import type { Clock } from "../voice/turn";

export type HealthStatus = "ok" | "failed" | "unknown";
export type Probe = { name: string; check(): boolean | HealthStatus | ProbeOutcome | Promise<boolean | HealthStatus | ProbeOutcome> };
/** A probe's answer with the reason in plain words: what the owner is told when it is not ok. */
export type ProbeOutcome = { status: HealthStatus; reason?: string };
export type ProbeResult = { name: string; status: HealthStatus; reason?: string };
/** The state of one provider (s-health-1): never part of the liveness verdict. */
export type ProviderStatus = { name: string; status: "ok" | "degraded" };
/** A configured role model (s-role-1): name and model id only, never a key. */
export type RoleModelStatus = { name: string; model: string };
/** The /healthz body: the liveness probes and the provider states, kept apart on purpose. */
export type HealthReport = { probes: ProbeResult[]; providers: ProviderStatus[]; roles?: RoleModelStatus[] };

/** Callers: /healthz, the watchdog and the task-start preflight. No I/O beyond supplied probes. */
export function runProbes(probes: readonly Probe[]): Promise<ProbeResult[]> {
  return Promise.all(probes.map(async (probe) => {
    try {
      const result = await probe.check();
      if (result === true) return { name: probe.name, status: "ok" };
      if (result === false) return { name: probe.name, status: "failed" };
      if (typeof result === "string") return { name: probe.name, status: result };
      return {
        name: probe.name,
        status: result.status,
        ...(result.reason === undefined ? {} : { reason: result.reason }),
      };
    } catch {
      return { name: probe.name, status: "unknown" };
    }
  }));
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimer: (callback, ms) => setTimeout(callback, ms),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** The task preflight and heartbeat use these same storage and executor checks. */
export function taskProbes(
  database: SqliteDatabase,
  executor: () => Promise<HealthStatus | ProbeOutcome>,
): Probe[] {
  return [
    { name: "sqlite", check: async () => (await database.get<{ ok: number }>("SELECT 1 AS ok"))?.ok === 1 },
    { name: "executor", check: executor },
  ];
}

/** The telegram probe's freshness window: more than three fetch timeouts (35 s) plus maximum
 * backoffs (60 s) without an answered getUpdates means the loop is stuck. */
export const TELEGRAM_FRESH_MS = 300_000;

/** Caller: run.ts. A disabled Telegram channel has no last-poll timestamp to check; until `watchTelegram` names one the probe passes the same way (d-nolater-1). */
export function createHealth(deps: {
  probes: Probe[];
  /** The provider states (s-health-1): read for the /healthz body, never for the liveness verdict. */
  providers?(): ProviderStatus[];
  /** The configured role models (s-role-1): shown by name in the /healthz body. */
  roles?(): RoleModelStatus[];
  clock?: Clock;
}) {
  const clock = deps.clock ?? systemClock;
  let lastPoll: () => number | undefined = () => undefined;
  let lastTick = clock.now();
  let lag = 0;
  const sample = () => {
    const now = clock.now();
    lag = Math.max(lag, now - lastTick);
    lastTick = now;
    timer = clock.setTimer(sample, 1000);
  };
  let timer = clock.setTimer(sample, 1000);
  const probes: Probe[] = [
    ...deps.probes,
    { name: "telegram", check: () => {
      const last = lastPoll();
      return last === undefined || clock.now() - last <= TELEGRAM_FRESH_MS;
    } },
    { name: "event_loop", check: () => Math.max(lag, clock.now() - lastTick) <= 5000 },
  ];
  // The latest round's results, undefined before the first one (the home card reads this,
  // s-home-1a); `run` and `report` both refresh it because either can be the last round.
  let latest: ProbeResult[] | undefined;
  return {
    run: async () => (latest = await runProbes(probes)),
    /** The /healthz body: the liveness probes and the provider states side by side. */
    report: async () => {
      latest = await runProbes(probes);
      return {
        probes: latest,
        providers: deps.providers?.() ?? [],
        ...(deps.roles === undefined ? {} : { roles: deps.roles() }),
      };
    },
    /** The latest round's results; undefined before the first `run()` or `report()`. */
    last: () => latest,
    resetLag: () => {
      clock.clearTimer(timer);
      lastTick = clock.now();
      lag = 0;
      timer = clock.setTimer(sample, 1000);
    },
    stop: () => clock.clearTimer(timer),
    /** The Telegram channel is built after the health (the card needs the health first); it names its last poll here. */
    watchTelegram: (next: () => number | undefined) => { lastPoll = next; },
  };
}

export function healthResponse(report: HealthReport): Response {
  return Response.json(report, {
    status: report.probes.every((result) => result.status === "ok") ? 200 : 503,
    headers: { "cache-control": "no-store" },
  });
}
