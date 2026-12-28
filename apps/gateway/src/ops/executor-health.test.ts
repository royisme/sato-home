// The executor's own health (`src/executor/health.ts`): the check runs the real start, so a
// broken sandbox is a failed executor (s-quiet-1). The `run` seam is a fake, so no real sandbox is
// needed; `Bun.which` is the only other thing the check reads.

import { expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { executorHealth } from "../executor/health";
import { SRT_BIN, piTempDir } from "../executor/sandbox";

const SCOPE = {
  cwd: process.cwd(),
  root: process.cwd(),
  env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR },
};

/** A fake run: it records the command and answers with an exit code and a complaint. */
const fakeRun = (code: number | null, stderr = "") => {
  const calls: { command: string; args: string[] }[] = [];
  return {
    calls,
    run: async (command: string, args: string[]) => {
      calls.push({ command, args });
      return { code, stderr };
    },
  };
};

test("a broken sandbox is a failed executor, and the reason says so in plain words", async () => {
  const which = spyOn(Bun, "which").mockReturnValue("/usr/local/bin/pi");
  try {
    const probe = fakeRun(1, "mkdir: /private/var/folders/x: Operation not permitted");
    const health = await executorHealth("pi", { run: probe.run, scope: SCOPE, sandbox: "srt" });
    expect(health.status).toBe("failed");
    expect(health.reason).toContain("the sandbox did not start");
    expect(health.reason).toContain("Operation not permitted");
  } finally {
    which.mockRestore();
  }
});

test("the probe runs the real start: srt with the task's settings creates the pi temp dir", async () => {
  const which = spyOn(Bun, "which").mockReturnValue("/usr/local/bin/pi");
  try {
    const probe = fakeRun(0);
    const health = await executorHealth("pi", { run: probe.run, scope: SCOPE, sandbox: "srt" });
    expect(health.status).toBe("ok");
    expect(probe.calls).toHaveLength(1);
    expect(probe.calls[0]!.command).toBe(SRT_BIN);
    expect(probe.calls[0]!.args[0]).toBe("--settings");
    expect(probe.calls[0]!.args[2]).toBe("-c");
    // The write a broken sandbox refuses: the pi temp dir the real start creates.
    expect(probe.calls[0]!.args[3]).toContain(`mkdir -p '${join(piTempDir(SCOPE), "agent")}'`);
  } finally {
    which.mockRestore();
  }
});

test("a sandbox that is off probes the executor alone", async () => {
  const which = spyOn(Bun, "which").mockReturnValue("/usr/local/bin/pi");
  try {
    const probe = fakeRun(0);
    const health = await executorHealth("pi", { run: probe.run, scope: SCOPE, sandbox: "off" });
    expect(health.status).toBe("ok");
    expect(probe.calls[0]!.command).toBe("/usr/local/bin/pi");
    expect(probe.calls[0]!.args).toEqual(["--version"]);
  } finally {
    which.mockRestore();
  }
});

test("an executor that does not start is failed, with its own complaint", async () => {
  const which = spyOn(Bun, "which").mockReturnValue("/usr/local/bin/claude");
  try {
    const probe = fakeRun(78, "claude: command not found");
    const health = await executorHealth("claude", { run: probe.run, scope: SCOPE });
    expect(health.status).toBe("failed");
    expect(health.reason).toContain("the executor did not start");
    expect(health.reason).toContain("command not found");
  } finally {
    which.mockRestore();
  }
});

test("codex has no probe and returns unknown without running anything", async () => {
  const which = spyOn(Bun, "which").mockImplementation(() => {
    throw new Error("must not look up codex");
  });
  try {
    const probe = fakeRun(0);
    expect(await executorHealth("codex", { run: probe.run, scope: SCOPE })).toEqual({ status: "unknown" });
    expect(probe.calls).toHaveLength(0);
  } finally {
    which.mockRestore();
  }
});

test("a missing executor is unknown", async () => {
  const which = spyOn(Bun, "which").mockReturnValue(null);
  try {
    const probe = fakeRun(0);
    expect(await executorHealth("pi", { run: probe.run, scope: SCOPE })).toEqual({ status: "unknown" });
    expect(probe.calls).toHaveLength(0);
  } finally {
    which.mockRestore();
  }
});

test("a probe that throws is unknown", async () => {
  const which = spyOn(Bun, "which").mockReturnValue("/usr/local/bin/pi");
  try {
    const health = await executorHealth("pi", {
      run: async () => {
        throw new Error("private details");
      },
      scope: SCOPE,
    });
    expect(health).toEqual({ status: "unknown" });
  } finally {
    which.mockRestore();
  }
});
