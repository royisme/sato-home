// The gateway's own check (s-self-1): at start the executor's sandbox and the configured model
// are tested, and a failure reaches the owner as one Telegram text with the cause in plain words,
// at any hour. The same cause is not repeated: the last cause is kept in
// `~/.homeagent/self-report.json`, so a restart that fails the same way says nothing again.
//
// The self-update that goes with it lives in `ops/self-restart.ts`; this file is the wiring of
// both and the one report they share.
//
// Callers: `run.ts` and this file's own test. Git, the clock and the phone are seams, so no test
// reaches a repository, a timer or Telegram.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { TaskController } from "../agent/tools";
import type { ProviderModels } from "../config/provider-models";
import { homeDir, writeAtomic } from "../config/store";
import type { Presence } from "../reach/presence";
import { SELF_LINES } from "../reach/self-lines";
import type { Telegram } from "../channels/telegram/telegram";
import type { Lang } from "../voice/host-lines";
import type { Clock } from "../voice/turn";
import type { VoiceLoop } from "../voice-loop-types";
import type { HealthStatus } from "./health";
import { readStarts, recentStarts } from "./lifecycle";
import { gitHead, startSelfRestart, type HeadReader } from "./self-restart";

/** One check's answer: the status and, when it did not pass, the cause in plain words. */
export type SelfCheck = { name: string; status: HealthStatus; reason?: string };

/** The cause of the first check that did not pass; undefined when they all passed. */
export function selfTestCause(checks: readonly SelfCheck[]): string | undefined {
  const bad = checks.find((check) => check.status === "failed");
  if (bad === undefined) return undefined;
  return bad.reason ?? `${bad.name} is not ready`;
}

/**
 * The executor's own health: the real sandbox start (s-quiet-1). An executor that cannot be
 * evaluated at all is a failure here too: a task would not start either.
 */
export function executorCheck(health: { status: HealthStatus; reason?: string }): SelfCheck {
  if (health.status === "ok") return { name: "the executor", status: "ok" };
  return {
    name: "the executor",
    status: "failed",
    reason: health.reason ?? "the executor did not start",
  };
}

/**
 * The configured conversation model: one the provider's own list holds. The builtin list is the
 * pinned choices and not the provider's, so it cannot say anything: the check is then unknown,
 * which is not a failure.
 */
export function modelCheck(deps: {
  provider: string;
  model: string;
  catalog: ProviderModels;
}): SelfCheck {
  const layer = deps.provider === "google" ? "c" : "t";
  if (deps.catalog.source(layer) === "builtin") {
    return { name: "the configured model", status: "unknown" };
  }
  const known = deps.catalog
    .list(layer)
    .some((item) => item.provider === deps.provider && item.id === deps.model);
  return known
    ? { name: "the configured model", status: "ok" }
    : {
        name: "the configured model",
        status: "failed",
        reason: `the configured model ${deps.provider}/${deps.model} is not one the provider offers`,
      };
}

/** The cause of the last report; a missing or unreadable file has none. */
function lastCause(file: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const cause = (parsed as { cause?: unknown }).cause;
    return typeof cause === "string" ? cause : undefined;
  } catch {
    return undefined;
  }
}

export type SelfReport = {
  /** Tell the owner about this cause, once: the same cause says nothing again. */
  tell(cause: string, text: string): Promise<void>;
};

/**
 * The one report the gateway sends about itself. The cause is kept only after the text went out,
 * so a send that failed is tried again by the next start.
 */
export function createSelfReport(deps: {
  /** The phone; the result says whether the text went out. */
  send(text: string): Promise<{ ok: boolean; reason?: string }>;
  /** The file the last cause is kept in. */
  file: string;
  onStage(stage: string, fields: Record<string, unknown>): void;
}): SelfReport {
  return {
    async tell(cause, text) {
      if (lastCause(deps.file) === cause) return;
      const result = await deps.send(text);
      if (!result.ok) {
        deps.onStage("self_report_failed", { reason: result.reason ?? "unknown" });
        return;
      }
      writeAtomic(deps.file, JSON.stringify({ cause }));
    },
  };
}

/**
 * The gateway's own check and self-update, in one call. The self-test runs in every gateway; the
 * self-restart only in a supervised one, because launchd is what starts the new build.
 */
export function startSelf(deps: {
  /** Any active task keeps the gateway busy, even when another task is focused. */
  active(): Promise<boolean>;
  /** Pending approvals keep the gateway busy. */
  controller: TaskController;
  /** The voice side: a live voice session means the gateway is not idle. */
  loop: VoiceLoop;
  /** The owner's presence: speech in the last two minutes means the gateway is not idle. */
  presence?: Presence;
  /** Media on the board: a sound that plays now keeps the gateway as it is (d-restartmedia-1). */
  playing?(): boolean;
  /** The model catalog the startup refreshed: the provider's own list of models. */
  catalog: ProviderModels;
  /** The configured conversation model. */
  model: { provider: string; model: string };
  /** The executor's own health: the real sandbox start (s-quiet-1). */
  executor(): Promise<{ status: HealthStatus; reason?: string }>;
  /** The owner's phone; undefined when Telegram is not configured. */
  telegram(): Telegram | undefined;
  /** The owner's language for the fixed lines. */
  language(): Lang;
  /** Only a supervised gateway is restarted by launchd. */
  supervised: boolean;
  onStage(stage: string, fields: Record<string, unknown>): void;
  /** The gateway leaves with this reason; launchd starts the new build. */
  exit(reason: string): void;
  /** The checkout's HEAD; a test injects a fake git. */
  head?: HeadReader;
  clock?: Clock;
}): void {
  const report = createSelfReport({
    send: (text) =>
      deps.telegram()?.send(text) ??
      Promise.resolve({ ok: false, reason: "Telegram is not configured" }),
    file: join(homeDir(), "self-report.json"),
    onStage: deps.onStage,
  });

  // The self-test at start: the executor's sandbox and the configured model. It runs in the
  // background, so a slow sandbox never holds the gateway back.
  void (async () => {
    const cause = selfTestCause([
      executorCheck(await deps.executor()),
      modelCheck({ provider: deps.model.provider, model: deps.model.model, catalog: deps.catalog }),
    ]);
    if (cause === undefined) return;
    deps.onStage("self_test_failed", { cause });
    await report.tell(cause, SELF_LINES[deps.language()].testFailed(cause));
  })().catch((error) =>
    deps.onStage("self_test_failed", {
      message: error instanceof Error ? error.message : String(error),
    }),
  );

  if (!deps.supervised) return;

  /**
   * The idle facts: a task that runs or waits, a live voice session, an approval nobody answered,
   * a sound playing on the board and speech in the last two minutes all keep the gateway as it is.
   */
  const idle = async (): Promise<boolean> => {
    if (await deps.active()) return false;
    if ((await deps.controller.requests?.() ?? []).length > 0) return false;
    if (deps.loop.state().voice !== "IDLE") return false;
    if (deps.playing?.() === true) return false;
    if (deps.presence?.reading().recentSpeech === true) return false;
    return true;
  };

  startSelfRestart({
    head: deps.head ?? gitHead(process.cwd()),
    idle,
    starts: () => recentStarts(readStarts(homeDir()), Date.now()),
    tell: (cause, text) => report.tell(cause, text),
    exit: deps.exit,
    language: deps.language,
    onStage: deps.onStage,
    ...(deps.clock === undefined ? {} : { clock: deps.clock }),
  });
}
