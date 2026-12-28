import { homeDir, writeAtomic } from "../config/store";
import { canaryTask, type CanaryOutcome } from "./canary-task";
import { canaryPath, type CanaryState } from "./canary-state";
import type { Telegram } from "../channels/telegram/telegram";

/** Persist before alerting: /status retains the failure even when Telegram cannot deliver it. */
export async function runCanary(options: {
  home?: string;
  telegram?: Pick<Telegram, "send">;
  run?: (home: string) => Promise<CanaryOutcome>;
  now?: () => number;
} = {}): Promise<CanaryState> {
  const home = options.home ?? homeDir();
  let outcome: CanaryOutcome;
  try {
    outcome = await (options.run ?? canaryTask)(home);
  } catch (error) {
    outcome = { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
  const state = { ...outcome, at: (options.now ?? Date.now)() };
  writeAtomic(canaryPath(home), `${JSON.stringify(state)}\n`);
  if (!state.ok) await options.telegram?.send(canaryFailureLine(state.reason));
  return state;
}

/**
 * The one text the owner gets when the daily self-check fails: the plain first sentence of the
 * reason, never the stack behind it. No file path: the owner reads it on the phone (owner 2026-11-10).
 */
export function canaryFailureLine(reason: string): string {
  const summary = (reason.split(/ \(|\n/)[0] ?? reason).slice(0, 200);
  return `每日自检失败：${summary}`;
}
