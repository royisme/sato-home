// The executor's own health: can a task start at all? The check runs the real start, not a
// version string: the sandbox (srt) is what breaks, and a version check outside the sandbox
// cannot see it (s-quiet-1: an EPERM on /var/folders went unseen for a whole evening).
// Callers: the heartbeat probe (`ops/health.ts`) and the new-task preflight (`agent/tasks.ts`).

import { config } from "../config";
import type { HealthStatus } from "../ops/health";
import type { ExecutorKind } from "./index";
import { buildSandboxSettings, wrapCommand, writeSettingsFile } from "./sandbox";

/** What the check found: the status, and in plain words what is wrong with it. */
export type ExecutorHealth = { status: HealthStatus; reason?: string };

/** How the probe runs a command; a test injects a fake srt, so no real sandbox is needed. */
export type ProbeRun = (
  command: string,
  args: string[],
  options: { cwd: string; env: Record<string, string | undefined> },
) => Promise<{ code: number | null; stderr: string }>;

export type ExecutorHealthDeps = {
  /** Runs the probe command; the default spawns it. */
  run?: ProbeRun;
  /** The scope the probe runs in: the gateway's own checkout, the host's home and temp dir. */
  scope?: { cwd: string; env: Record<string, string | undefined> };
  /** The sandbox the probe must start; `off` probes the executor alone. */
  sandbox?: "srt" | "off";
};

/** How long the probe waits for the start it runs (sandbox and executor together). */
const PROBE_TIMEOUT_MS = 15_000;

/** The scope of the probe: a task's own scope, with the gateway's checkout as its directory. */
const defaultScope = () => ({
  cwd: process.cwd(),
  env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR },
});

/** The probe's own spawn: the exit code and what the command complained about. */
const defaultRun: ProbeRun = async (command, args, options) => {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(options.env)) {
    if (value !== undefined) env[key] = value;
  }
  const child = Bun.spawn([command, ...args], {
    cwd: options.cwd,
    env,
    stdout: "ignore",
    stderr: "pipe",
    timeout: PROBE_TIMEOUT_MS,
  });
  const stderr = await new Response(child.stderr).text();
  const code = await child.exited;
  // A killed child says nothing about the executor: the probe cannot tell a timeout from a fault.
  if (child.signalCode !== null) throw new Error("the probe was killed");
  return { code, stderr };
};

/** The last line of what the command said: the reason the owner reads. */
const complaint = (stderr: string): string => {
  const lines = stderr
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const last = lines[lines.length - 1];
  return last === undefined ? "no output" : last.slice(0, 200);
};

/**
 * Whether the executor can start: the real start, with the task's own settings. For `pi` inside
 * the sandbox that is `srt` with the settings a task gets, and the command creates the pi temp
 * dir — the write a broken sandbox refuses.
 */
export async function executorHealth(
  kind: ExecutorKind,
  deps: ExecutorHealthDeps = {},
): Promise<ExecutorHealth> {
  if (kind === "codex") return { status: "unknown" };
  const command = Bun.which(kind === "pi" ? "pi" : "claude");
  if (command === null) return { status: "unknown" };
  const scope = deps.scope ?? defaultScope();
  const sandbox = deps.sandbox ?? config.executor.sandbox;
  const run = deps.run ?? defaultRun;
  try {
    if (kind === "pi" && sandbox === "srt") {
      const task = { cwd: scope.cwd, root: scope.cwd, env: scope.env, home: scope.env.HOME ?? "" };
      const settings = writeSettingsFile(buildSandboxSettings(task, config.executor));
      try {
        const launch = wrapCommand(command, ["--version"], settings.path, task);
        const result = await run(launch.command, launch.args, { cwd: task.cwd, env: scope.env });
        if (result.code !== 0) {
          return { status: "failed", reason: `the sandbox did not start: ${complaint(result.stderr)}` };
        }
        return { status: "ok" };
      } finally {
        settings.cleanup();
      }
    }
    const result = await run(command, ["--version"], { cwd: scope.cwd, env: scope.env });
    if (result.code !== 0) {
      return { status: "failed", reason: `the executor did not start: ${complaint(result.stderr)}` };
    }
    return { status: "ok" };
  } catch {
    return { status: "unknown" };
  }
}
