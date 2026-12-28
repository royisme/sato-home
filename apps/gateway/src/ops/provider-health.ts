// The provider health (s-health-1): how many probes failed in a row, and the state the /healthz
// body shows. Two failures in a row make a provider degraded, one success makes it ok again, and
// every change sends the owner one line — never one line per failed probe.
//
// A degraded provider never touches the liveness verdict: the watchdog's strikes are the liveness
// probes' alone (s-ops-2), so an outage at a provider never restarts the gateway.
//
// Callers: `run.ts` (the wiring below) and `ops/provider-health.test.ts`.

import { PROVIDER_LINES } from "../channels/telegram/telegram-lines";
import type { Telegram } from "../channels/telegram/telegram";
import type { Lang } from "../voice/host-lines";
import type { Clock } from "../voice/turn";
import { runProbes, systemClock, type HealthStatus, type Probe, type ProviderStatus } from "./health";
import { createProviderProbes, type ProviderKeys } from "./provider-probes";

/** The probe period: five minutes. */
const PROBE_PERIOD_MS = 300_000;

/** How many failures in a row make a provider degraded. */
const DEGRADED_AFTER = 2;

/** One change of a provider's state; the owner hears about it once. */
export type ProviderTransition = { name: string; status: "ok" | "degraded" };

export type ProviderHealth = {
  /** One cycle: every probe runs once and the states move. */
  run(): Promise<void>;
  /** The state of every provider, for the /healthz body. */
  status(): ProviderStatus[];
  /** One cycle now, then one every five minutes. */
  start(): void;
  stop(): void;
};

/** The tracker: the state of every provider and the one callback a change makes. */
export function createProviderHealth(deps: {
  probes: Probe[];
  /** One call per change of a state; a probe that only failed again says nothing. */
  onTransition?(event: ProviderTransition): void;
  clock?: Clock;
}): ProviderHealth {
  const clock = deps.clock ?? systemClock;
  const failures = new Map<string, number>();
  const states = new Map<string, ProviderStatus["status"]>();
  let started = false;
  let stopped = false;
  let timer: unknown;

  const apply = (name: string, status: HealthStatus) => {
    // A probe that cannot be evaluated is neither a failure nor a success: the state waits.
    if (status === "unknown") return;
    if (status === "ok") {
      failures.set(name, 0);
      if (states.get(name) === "degraded") {
        states.set(name, "ok");
        deps.onTransition?.({ name, status: "ok" });
      }
      return;
    }
    const count = (failures.get(name) ?? 0) + 1;
    failures.set(name, count);
    if (count >= DEGRADED_AFTER && states.get(name) !== "degraded") {
      states.set(name, "degraded");
      deps.onTransition?.({ name, status: "degraded" });
    }
  };

  const cycle = async () => {
    const results = await runProbes(deps.probes);
    results.forEach((result) => apply(result.name, result.status));
  };

  const tick = async () => {
    await cycle();
    if (!stopped) timer = clock.setTimer(() => void tick(), PROBE_PERIOD_MS);
  };

  return {
    run: cycle,
    status: () =>
      deps.probes.map((probe) => ({ name: probe.name, status: states.get(probe.name) ?? "ok" })),
    start: () => {
      if (started) return;
      started = true;
      void tick();
    },
    stop: () => {
      stopped = true;
      clock.clearTimer(timer);
    },
  };
}

export type ProviderWatch = {
  /** The state of every provider, for the /healthz body. */
  status(): ProviderStatus[];
  /** One cycle: every provider is probed once. */
  run(): Promise<void>;
  /** Keeps the channel's client (undefined when Telegram is not configured), then one cycle now and one every five minutes. */
  start(telegram: Telegram | undefined): void;
  stop(): void;
};

/**
 * The server's own wiring: the probes, the tracker and the one line the owner sees. The channel's
 * client comes with `start`, which runs after the Telegram channel is built, so the wiring is built before it (d-nolater-1).
 */
export function startProviderHealth(deps: {
  /** The three roles and their keys, read from the env the server already uses. */
  keys: ProviderKeys;
  /** The owner's configured language (s-i18n-tg). */
  language(): Lang;
  /** The server's fetch; a test injects its own and reaches no provider. */
  fetch?: typeof fetch;
  clock?: Clock;
  onStage?(stage: string, fields?: Record<string, unknown>): void;
}): ProviderWatch {
  let toldNotConfigured = false;
  // undefined when Telegram is not configured, and then no line is sent.
  let telegram: Telegram | undefined;
  const health = createProviderHealth({
    probes: createProviderProbes({
      fetch: deps.fetch ?? fetch,
      keys: deps.keys,
      clock: deps.clock,
    }),
    onTransition: (event) => {
      if (telegram === undefined) {
        if (!toldNotConfigured) {
          toldNotConfigured = true;
          deps.onStage?.("telegram_not_configured", { reason: "no token or chat id" });
        }
        return;
      }
      const lines = PROVIDER_LINES[deps.language()];
      const text = event.status === "degraded" ? lines.degraded(event.name) : lines.recovered(event.name);
      void telegram.send(text).then((result) => {
        if (!result.ok) deps.onStage?.("provider_line_failed", { provider: event.name, reason: result.reason });
      });
    },
    clock: deps.clock,
  });
  return {
    status: health.status, run: health.run, stop: health.stop,
    start: (client) => { telegram = client; health.start(); },
  };
}
