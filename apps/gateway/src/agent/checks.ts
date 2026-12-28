// A task's checks (m2-f). The task system runs no check (s-done-2, r-check-1): `runChecks` stays
// for the verify harness (verify/fixture.ts), the owner's own checker, and `spawnCommand` and
// `isGitRepository` for the stop card (agent/stop-card.ts). Nothing here uses a shell: the argv is
// spawned exactly as written; a test injects `run` so no child starts.

import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** A command that ran: its exit code and everything it printed, both streams. */
export type CommandResult = { exitCode: number; output: string };

/** Runs one argv in a directory, no shell, killed by its own timeout. Injectable for tests. */
export type CommandRunner = (argv: string[], cwd: string, timeoutMs: number) => Promise<CommandResult>;

/** A check that runs longer is killed: 120 s, the slice's number (s-real-1). */
export const CHECK_TIMEOUT_MS = 120 * 1000;

/** How many lines of the check's output the task row keeps: the last ones, where the failure is. */
export const CHECK_OUTPUT_LINES = 20;

/** The default runner: no shell, both streams kept, SIGKILL at the timeout (124 is the timeout code). */
export const spawnCommand: CommandRunner = async (argv, cwd, timeoutMs) => {
  const child = Bun.spawn(argv, { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, timeoutMs);
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout as ReadableStream<Uint8Array>).text(),
    new Response(child.stderr as ReadableStream<Uint8Array>).text(),
  ]);
  const exitCode = await child.exited;
  clearTimeout(timer);
  return { exitCode: timedOut ? 124 : exitCode, output: `${stdout}${stderr}` };
};

/** What `ha_tasks.verification_json` records: the command, its exit code and the commit it ran on. */
export type ChecksResult = {
  /** The argv as one line, for the row and the spoken sentence. */
  command: string;
  exitCode: number;
  /** `git rev-parse HEAD` in the same directory: the checks passed on this commit or on no commit. */
  head: string;
  /** The last lines of both streams; the head of a long run is the noise, not the failure. */
  outputTail: string;
  /** The verdict the completion line is built from: the exit code and the tests that ran. */
  passed: boolean;
};

/**
 * Whether the check found no test to run. `bun test` exits 1 when it finds no test file at all, but
 * a file without a test in it exits 0 and says "Ran 0 tests": that is a check that proved nothing,
 * so it is a failure (s-real-1).
 */
const noTestsRan = (output: string): boolean => /\b0 tests\b/.test(output);

/** The last lines of a run's output: the failure is at the end, not at the head. */
const outputTail = (output: string, lines: number = CHECK_OUTPUT_LINES): string =>
  output.split("\n").slice(-lines).join("\n");

/**
 * Whether the directory is inside a working tree, without asking git. A task directory is a plain directory
 * (git is optional), so the head is only read where one exists; anywhere else it stays empty.
 */
export const isGitRepository = (directory: string): boolean => {
  let current = resolve(directory);
  while (true) {
    // A linked checkout's `.git` is a file, a main checkout's a directory: `existsSync` covers both.
    if (existsSync(join(current, ".git"))) return true;
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
};

/** Run the project's check argv and read the commit it ran on, both through the same runner. */
export async function runChecks(
  cwd: string,
  argv: string[],
  options: { timeoutMs: number; run?: CommandRunner; isRepository?: (directory: string) => boolean },
): Promise<ChecksResult> {
  const run = options.run ?? spawnCommand;
  const check = await run(argv, cwd, options.timeoutMs);
  // No repository means no commit to name, and `git rev-parse` would only print its complaint.
  const head = (options.isRepository ?? isGitRepository)(cwd)
    ? (await run(["git", "rev-parse", "HEAD"], cwd, options.timeoutMs)).output.trim()
    : "";
  return {
    command: argv.join(" "),
    exitCode: check.exitCode,
    head,
    outputTail: outputTail(check.output),
    // The exit code decides it, and a run that found no test proves nothing: both are a failure.
    passed: check.exitCode === 0 && !noTestsRan(check.output),
  };
}
