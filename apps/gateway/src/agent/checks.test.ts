// The checks of m2-f: the argv runner and the head it records. Caller: `bun test`. Only the
// repository tests start a real child, `git` in a temporary directory; the rest inject the runner.

import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isGitRepository, runChecks, type CommandRunner } from "./checks";

test("runChecks returns the command, the exit code, the head and the last 20 lines", async () => {
  const seen: string[][] = [];
  const run: CommandRunner = async (argv) => {
    seen.push(argv);
    if (argv[0] === "git") return { exitCode: 0, output: "abc123\n" };
    return { exitCode: 3, output: `${"x".repeat(2100)}\nTAIL` };
  };

  const result = await runChecks("/tmp/worktree", ["bun", "test"], {
    timeoutMs: 1_000,
    run,
    // `/tmp/worktree` is no repository; the fake stands in for one so the head is read.
    isRepository: () => true,
  });

  expect(result.command).toBe("bun test");
  expect(result.exitCode).toBe(3);
  expect(result.head).toBe("abc123");
  // The tail is the last lines, not the last characters: the failure is at the end.
  expect(result.outputTail.split("\n")).toHaveLength(2);
  expect(result.outputTail.endsWith("TAIL")).toBe(true);
  expect(result.passed).toBe(false);
  // Both runs share the injected runner; the head is read in the same directory.
  expect(seen).toEqual([
    ["bun", "test"],
    ["git", "rev-parse", "HEAD"],
  ]);
});

test("runChecks keeps the last 20 lines of a long run", async () => {
  const lines = Array.from({ length: 40 }, (_, index) => `line ${index}`);
  const run: CommandRunner = async (argv) =>
    argv[0] === "git" ? { exitCode: 0, output: "abc123\n" } : { exitCode: 0, output: lines.join("\n") };

  const result = await runChecks("/tmp/worktree", ["bun", "test"], { timeoutMs: 1_000, run, isRepository: () => true });

  expect(result.outputTail.split("\n")).toHaveLength(20);
  expect(result.outputTail.split("\n")[0]).toBe("line 20");
  expect(result.outputTail.endsWith("line 39")).toBe(true);
  expect(result.passed).toBe(true);
});

test("a check that ran no test at all is a failure, whatever its exit code says", async () => {
  // `bun test` on a file without a test in it exits 0 and says "Ran 0 tests": that proves nothing.
  const run: CommandRunner = async (argv) =>
    argv[0] === "git"
      ? { exitCode: 0, output: "abc123\n" }
      : { exitCode: 0, output: " 0 pass\n 0 fail\nRan 0 tests across 1 file. [2.00ms]\n" };

  const result = await runChecks("/tmp/worktree", ["bun", "test"], { timeoutMs: 1_000, run, isRepository: () => true });

  expect(result.exitCode).toBe(0);
  expect(result.passed).toBe(false);
  expect(result.outputTail).toContain("Ran 0 tests");
});

test("runChecks runs a real argv without a shell and reads the real HEAD", async () => {
  const directory = mkdtempSync(join(tmpdir(), "homeagent-checks-"));
  try {
    execFileSync("git", ["init"], { cwd: directory });
    execFileSync("git", ["-c", "user.email=a@b", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"], {
      cwd: directory,
    });
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: directory, encoding: "utf8" }).trim();

    const result = await runChecks(directory, ["git", "status", "--porcelain"], { timeoutMs: 10_000 });

    expect(result).toMatchObject({ command: "git status --porcelain", exitCode: 0, head, outputTail: "" });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("runChecks outside a repository asks git nothing and records no head", async () => {
  const seen: string[][] = [];
  const run: CommandRunner = async (argv) => {
    seen.push(argv);
    return { exitCode: 0, output: "ok\n" };
  };

  const result = await runChecks("/tmp/not-a-repo", ["true"], { timeoutMs: 1_000, run });

  expect(result).toMatchObject({ command: "true", exitCode: 0, head: "" });
  expect(seen).toEqual([["true"]]);
});

test("isGitRepository finds a working tree, including a worktree's .git file", () => {
  const root = mkdtempSync(join(tmpdir(), "homeagent-repo-"));
  try {
    expect(isGitRepository(root)).toBe(false);
    execFileSync("git", ["init"], { cwd: root });
    expect(isGitRepository(root)).toBe(true);
    // A directory inside the tree, and the worktree shape whose `.git` is a file.
    mkdirSync(join(root, "src", "deep"), { recursive: true });
    expect(isGitRepository(join(root, "src", "deep"))).toBe(true);
    const linked = join(root, "-wt");
    mkdirSync(linked);
    writeFileSync(join(linked, ".git"), "gitdir: /elsewhere\n");
    expect(isGitRepository(linked)).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
