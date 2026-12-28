// Proves what `canaryArgs` and `verifyArgs` accept and refuse: each entry's arguments parse with commander, and a
// usage error comes back as exit code 1 with an `error:` line, `--help` as 0 on stdout (docs/code/cli.md C5).
// Imports only `entry-args.ts`, so no config, store or channel loads.

import { describe, expect, test } from "bun:test";
import { canaryArgs, verifyArgs } from "./entry-args";

const CASES = ["alpha", "beta"] as const;

/** The two sinks commander writes to, kept as the lines it printed. */
const record = () => {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (text: string) => void out.push(text), err: (text: string) => void err.push(text) } };
};

describe("canaryArgs", () => {
  test("--once alone runs without the owner text", async () => {
    const { io, err } = record();
    expect(await canaryArgs(["--once"], io)).toEqual({ notify: false });
    expect(err).toEqual([]);
  });

  test("--once --notify texts the owner on a failure", async () => {
    const { io, err } = record();
    expect(await canaryArgs(["--once", "--notify"], io)).toEqual({ notify: true });
    expect(err).toEqual([]);
  });

  test("no argument is a usage error with the help under it", async () => {
    const { io, err } = record();
    expect(await canaryArgs([], io)).toBe(1);
    expect(err[0]).toContain("error:");
    expect(err.join("\n")).toContain("--once");
  });

  test("--notify alone is a usage error: --once is required", async () => {
    const { io, err } = record();
    expect(await canaryArgs(["--notify"], io)).toBe(1);
    expect(err[0]).toContain("error:");
  });

  test("an extra argument is a usage error", async () => {
    const { io, err } = record();
    expect(await canaryArgs(["--once", "--notify", "extra"], io)).toBe(1);
    expect(err[0]).toContain("error:");
  });

  test("--help writes the help to stdout and exits 0", async () => {
    const { io, out, err } = record();
    expect(await canaryArgs(["--help"], io)).toBe(0);
    const help = out.join("\n");
    expect(help).toContain("Runs the canary task once");
    expect(help).toContain("a failure texts the owner only with --notify; daily timer is off");
    expect(err).toEqual([]);
  });
});

describe("verifyArgs", () => {
  test("all, smoke and a case name are accepted", async () => {
    const { io, err } = record();
    expect(await verifyArgs(["all"], CASES, io)).toEqual({ case: "all", executor: undefined });
    expect(await verifyArgs(["smoke"], CASES, io)).toEqual({ case: "smoke", executor: undefined });
    expect(await verifyArgs(["alpha"], CASES, io)).toEqual({ case: "alpha", executor: undefined });
    expect(err).toEqual([]);
  });

  test("--executor picks the backend", async () => {
    const { io, err } = record();
    expect(await verifyArgs(["alpha", "--executor", "claude"], CASES, io)).toEqual({ case: "alpha", executor: "claude" });
    expect(err).toEqual([]);
  });

  test("a case the verifier does not know is a usage error", async () => {
    const { io, err } = record();
    expect(await verifyArgs(["nope"], CASES, io)).toBe(1);
    expect(err[0]).toContain("error:");
  });

  test("an unknown --executor value is a usage error", async () => {
    const { io, err } = record();
    expect(await verifyArgs(["all", "--executor", "x"], CASES, io)).toBe(1);
    expect(err[0]).toContain("error:");
  });

  test("--help writes the help to stdout and exits 0", async () => {
    const { io, out, err } = record();
    expect(await verifyArgs(["--help"], CASES, io)).toBe(0);
    const help = out.join("\n");
    expect(help).toContain("Usage: verify:real");
    expect(help).toContain("The case to run");
    expect(help).toContain("The backend the executor cases");
    expect(err).toEqual([]);
  });

  test("C9: invalid case hides the typed value from stderr", async () => {
    const { io, out, err } = record();
    expect(await verifyArgs(["fake-argv-key-01"], CASES, io)).toBe(1);
    expect(out).toEqual([]);
    expect(err.join("\n")).not.toContain("fake-argv-key-01");
    expect(err[0]).toStartWith("error: command-argument value '***' is invalid for argument 'case'.");
  });
});
