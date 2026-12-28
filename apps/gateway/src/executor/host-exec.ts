// The host side of the host_exec tool (s-host-1, docs/host-exec-design.md sections 4 and 6): the
// check a request passes before any card, the runner that spawns exactly the approved argv, and the
// texts the model reads. The sandboxed child never runs a command; only the gateway does, and only
// for the one call the owner allowed.
// Callers: executor/pi-host.ts.

import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { join, resolve } from "node:path";
import { stopsOf } from "../claude/hard-stops";
import { inside, secret, target, type OwnerHardStop } from "../claude/scope";
import { config } from "../config";
import { MAX_PATH_CHARS } from "../voice/line-text";
import { PROTECTED_HOME } from "./protected-paths";
import type { StartTaskParams } from "./types";
import { scopeOf } from "./write-grant";

/** What the owner is shown and what runs: the normalised call. `command` is the display form of `argv`. */
export type HostCall = { command: string; argv: string[]; cwd: string; reason: string };

export type HostRun = {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  aborted: boolean;
  ms: number;
  output: string;
  totalChars: number;
  startError?: string;
};

export const HOST_EXEC_TIMEOUT_MS = 600_000;
/** The only variables the command sees: no provider key, no voice-side key, no HOMEAGENT_*. */
export const HOST_ENV = ["PATH", "HOME", "TMPDIR", "LANG", "USER"];
/** The card shows the command on one line, so a longer one is refused instead of cut. */
const MAX_COMMAND_CHARS = 160;
const KEPT_OUTPUT_CHARS = 16_000;
const KILL_GRACE_MS = 5000;

export const NOT_RUN_TEXT =
  "The owner did not allow this command; it did not run. Do not retry it unless the owner asks.";

export const refusedText = (reason: string): string =>
  `homeagent refused this command before asking the owner: ${reason}. It never runs on the host, even with approval; do not ask again.`;

/** The argv as one line: bare when safe, else single-quoted. The same argv always gives the same text. */
export const quoteArgv = (argv: string[]): string =>
  argv
    .map((part) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(part) ? part : `'${part.replaceAll("'", "'\\''")}'`))
    .join(" ");

/** The owner's standing rules (`config.executor.hardStops`), compiled on each check; an invalid one is skipped. */
const ownerStops = (): OwnerHardStop[] =>
  config.executor.hardStops.flatMap(({ pattern, decision }): OwnerHardStop[] => {
    try {
      return [{ pattern: new RegExp(pattern), decision }];
    } catch {
      return [];
    }
  });

/**
 * Refuse a host_exec request before any card (design section 4): shape, control characters, a command
 * too long to show whole, the directory, path arguments and the hard stops (ask class included).
 */
export function checkHostCall(raw: unknown, task: StartTaskParams): { call: HostCall } | { refused: string } {
  const { argv, reason, cwd } = (raw ?? {}) as { argv?: unknown; reason?: unknown; cwd?: unknown };
  // The reason is cleaned, not refused: it is model text on the card.
  const cleaned =
    typeof reason === "string" ? reason.replace(/\p{Cc}/gu, " ").replace(/\s+/g, " ").trim().slice(0, 200) : "";
  if (
    !Array.isArray(argv) || argv.length < 1 || argv.length > 32 ||
    !argv.every((part) => typeof part === "string" && part !== "") ||
    cleaned === "" || (cwd !== undefined && typeof cwd !== "string")
  ) return { refused: "malformed request" };
  const parts = argv as string[];
  const given = cwd as string | undefined;
  if ([...parts, ...(given === undefined ? [] : [given])].some((part) => /\p{Cc}/u.test(part)))
    return { refused: "a control character in the command" };
  const command = quoteArgv(parts);
  if (command.length > MAX_COMMAND_CHARS) return { refused: "too long to show the owner whole" };

  const scope = scopeOf(task);
  // Real paths on both sides: `target` resolves symlinks, so the home must be resolved too.
  const home = target(scope, scope.home);
  const protectedPath = (path: string) =>
    secret(path, home) !== undefined || PROTECTED_HOME.some((entry) => inside(path, resolve(home, entry)));
  const dir = target(scope, given ?? scope.cwd);
  if (dir.length > MAX_PATH_CHARS) return { refused: "the directory path is too long to show the owner whole" };
  // ENOTDIR (a path under a regular file) and EACCES throw even with throwIfNoEntry: false.
  let isDir = false;
  try { isDir = statSync(dir).isDirectory(); } catch { /* refused below */ }
  if (!isDir) return { refused: "the directory does not exist" };
  if (protectedPath(dir)) return { refused: "the directory is protected" };
  for (const part of parts) {
    if ((part.startsWith("/") || part.startsWith("~/")) && protectedPath(target(scope, part)))
      return { refused: "an argument names a protected path" };
  }

  const stops = stopsOf(command, ownerStops());
  const stop = stops.find((candidate) => candidate.decision === "deny") ?? stops[0];
  if (stop !== undefined) return { refused: `${stop.reason} (${stop.id})` };
  return { call: { command, argv: parts, cwd: dir, reason: cleaned } };
}

/**
 * Run the call: no shell, stdin closed, the five variables of HOST_ENV, its own process group so one
 * kill reaches its children. The check runs again first, so this function is the boundary whatever
 * path reached it. `timeoutMs` is injectable for tests only; the model cannot change it.
 */
export function runHostCommand(
  call: HostCall,
  task: StartTaskParams,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<HostRun> {
  const checked = checkHostCall(call, task);
  const empty = { exitCode: null, signal: null, timedOut: false, aborted: false, ms: 0, output: "", totalChars: 0 };
  if ("refused" in checked) return Promise.resolve({ ...empty, startError: `refused: ${checked.refused}` });
  const { argv, cwd } = checked.call;

  const env: Record<string, string> = {};
  for (const key of HOST_ENV) {
    const value = task.env[key];
    if (value !== undefined) env[key] = value;
  }
  // The gateway's PATH may lack ~/.local/bin, where sonovel-cf and the so-novel-rs it calls live (s-novel-1).
  // Appended, so no program found today is shadowed.
  if (env.HOME !== undefined) {
    const bin = join(env.HOME, ".local/bin");
    if (!(env.PATH ?? "").split(":").includes(bin)) env.PATH = [env.PATH, bin].filter(Boolean).join(":");
  }
  return new Promise<HostRun>((done) => {
    const started = Date.now();
    let tail = "";
    let total = 0;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const child = spawn(argv[0]!, argv.slice(1), { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: true });

    /** TERM to the whole group, KILL after the grace period. The group may be gone already. */
    const killGroup = (signal: "SIGTERM" | "SIGKILL") => {
      try {
        process.kill(-child.pid!, signal);
      } catch {
        // Gone between the exit and this call; nothing left to stop.
      }
    };
    const stop = () => {
      if (killTimer !== undefined || child.pid === undefined) return;
      killGroup("SIGTERM");
      killTimer = setTimeout(() => killGroup("SIGKILL"), KILL_GRACE_MS);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, options.timeoutMs ?? HOST_EXEC_TIMEOUT_MS);
    const onAbort = () => {
      aborted = true;
      stop();
    };
    if (options.signal?.aborted === true) onAbort();
    else options.signal?.addEventListener("abort", onAbort, { once: true });

    const finish = (rest: Partial<HostRun>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", onAbort);
      done({ ...empty, timedOut, aborted, ms: Date.now() - started, output: tail, totalChars: total, ...rest });
    };
    for (const stream of [child.stdout, child.stderr]) {
      stream?.setEncoding("utf8");
      stream?.on("data", (chunk: string) => {
        total += chunk.length;
        tail = (tail + chunk).slice(-KEPT_OUTPUT_CHARS);
      });
    }
    child.on("error", (error: Error) => finish({ startError: error.message }));
    child.on("close", (code: number | null, signal: string | null) => finish({ exitCode: code, signal }));
  });
}

/** The tool result the model reads, built by code from what the run did (design section 6). */
export function hostResultText(call: HostCall, run: HostRun): string {
  const head = [
    "Ran on the owner's Mac, outside the sandbox, approved once by the owner.",
    `command: ${call.command}`,
    `cwd: ${call.cwd}`,
  ];
  if (run.startError !== undefined) return [...head, `exit: could not start: ${run.startError}`].join("\n");
  const exit = run.timedOut
    ? `killed by ${run.signal ?? "SIGTERM"} after the ${HOST_EXEC_TIMEOUT_MS / 1000} s timeout`
    : run.aborted
      ? "stopped: the task was interrupted"
      : run.signal !== null
        ? `killed by ${run.signal}`
        : `${run.exitCode} · ${(run.ms / 1000).toFixed(1)} s`;
  return [
    ...head,
    `exit: ${exit}`,
    `output (last ${run.output.length} of ${run.totalChars} chars):`,
    run.output,
  ].join("\n");
}
