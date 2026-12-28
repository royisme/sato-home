// The real verifier registry (s-verify-1): `bun run verify:real <case>|all` runs the named real
// cases (the read-only looks of `verify/live.ts`, `verify/quota.ts`'s limit texts, s-quota-2, the
// executor cases of `verify/exec-cases.ts`, s-verify-2) and writes one result file per case under `~/.homeagent/verify/`, so
// the lead's landing rule, Telegram `/status` (one line per file, `channels/telegram/telegram-commands.ts`)
// and s-verify-4 all read the same verdicts. The exit code is 0 only when no case failed: an
// `unknown` canary is not a failure.
//
// Every case is read-only towards the gateway: the clock, git, the pid check, the environment
// values and the read-only database handle are seams of `VerifyDeps`, so a test needs no
// repository, no process and no gateway.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExecutorKind } from "../executor";
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { homeDir, writeAtomic } from "../config/store";
import { execCases } from "./exec-cases";
import { verifyCases as liveCases } from "./live";
import { quota } from "./quota";

/** The read-only cases of live.ts and the quota case (s-quota-2, quota.ts). */
export const verifyCases: Record<string, VerifyCase> = { ...liveCases, quota };

/** Every case the registry knows, in the order `all` runs them: the live cases, the quota case,
 * then the executor cases. */
const cases: Record<string, VerifyCase> = { ...verifyCases, ...execCases };

export const CASE_NAMES = Object.keys(cases);

/**
 * The read-only cases of the live verifier and the quota case.
 */
export const SMOKE_CASES = ["log", "self", "tick", "quota"] as const;

/**
 * The executor cases, run after every new build as part of the smoke run.
 */
export const EXECUTOR_CASES = ["canary", "ask", "skill-native"] as const;

export type VerifyStatus = "ok" | "fail" | "unknown";

/** What one case says; `run` stamps `at` and `head` before the file is written. */
export type VerifyOutcome = { status: VerifyStatus; reason: string };
export type VerifyResult = VerifyOutcome & { at: number; head?: string };

/** The seams every case reads; the CLI wires the real ones, a test the fakes. */
export type VerifyDeps = {
  /** `~/.homeagent`, or HOMEAGENT_HOME: the gateway's own state files live here. */
  home: string;
  now(): number;
  /** The zone a limit text without one of its own is read in: the owner's quiet-hours zone. */
  timeZone: string;
  /** This checkout's HEAD (`git rev-parse HEAD`); undefined when git cannot say. */
  head(): Promise<string | undefined>;
  /** This checkout's HEAD commit time, epoch ms; undefined when git cannot say. */
  headAt(): Promise<number | undefined>;
  /** Whether a pid still has a process; run-<pid>.json names the gateway's own. */
  alive(pid: number): boolean;
  /** The gateway's database, opened read-only: a live case never writes it. */
  database(): SqliteDatabase;
  envValues: readonly string[];
  canary(options: { home: string }): Promise<{ ok: boolean; reason: string }>;
  /** The backend the executor cases run their tasks on (`--executor`); absent, pi. */
  executor?: ExecutorKind;
};

export type VerifyCase = (deps: VerifyDeps) => Promise<VerifyOutcome>;

/** Where the result files land, and what `/status` reads. */
export const verifyDir = (home = homeDir()): string => join(home, "verify");

/** One `/status` line: the case's name and its latest recorded status. */
export type VerifyStateLine = { name: string; status: VerifyStatus };

const STATUSES: readonly VerifyStatus[] = ["ok", "fail", "unknown"];

const isStatus = (value: unknown): value is VerifyStatus =>
  typeof value === "string" && (STATUSES as readonly string[]).includes(value);

/** The case files `/status` shows, sorted by name; a file that does not read is skipped. */
export function readVerifyStates(home = homeDir()): VerifyStateLine[] {
  let names: string[];
  try {
    names = readdirSync(verifyDir(home));
  } catch {
    return [];
  }
  const states: VerifyStateLine[] = [];
  for (const name of names) {
    const id = /^([\w-]+)\.json$/.exec(name)?.[1];
    if (id === undefined) continue;
    try {
      const status = (JSON.parse(readFileSync(join(verifyDir(home), name), "utf8")) as { status?: unknown }).status;
      if (isStatus(status)) states.push({ name: id, status });
    } catch { /* /status shows what reads; a broken file is the verify run's to report */ }
  }
  return states.sort((left, right) => left.name.localeCompare(right.name));
}

/** A thrown case is a failed one, with the error's own message as the reason. */
const failOf = (error: unknown): VerifyOutcome => ({
  status: "fail",
  reason: error instanceof Error ? error.message : String(error),
});

/** Run the named cases, write each result file, and return the results by name. */
export async function verify(
  names: readonly string[],
  deps: VerifyDeps,
): Promise<Record<string, VerifyResult>> {
  const head = await deps.head();
  const results: Record<string, VerifyResult> = {};
  for (const name of names) {
    const outcome = await cases[name]!(deps).catch(failOf);
    const result: VerifyResult = {
      ...outcome,
      at: deps.now(),
      ...(head === undefined ? {} : { head }),
    };
    writeAtomic(join(verifyDir(deps.home), `${name}.json`), `${JSON.stringify(result)}\n`);
    results[name] = result;
  }
  return results;
}

/** The exit code's one rule: 0 only when no case failed. */
export const anyFailed = (results: Record<string, VerifyResult>): boolean =>
  Object.values(results).some((result) => result.status === "fail");
