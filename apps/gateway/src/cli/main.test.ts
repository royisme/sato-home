// Purpose: proves `runCli` dispatches commander subcommands, prints help (`--help`/`-h`), exits 1 on usage errors, and exits 130 with nothing written on `ExitPromptError` (r-hacli-1).
import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OLD_LAUNCHD_LABEL } from "../ops/doctor";
import { repoRoot, runCli, type CliWorld } from "./main";
import type { CliIo } from "./config-cli";
import type { EnvIo } from "./env-cli";

function io(over: Partial<EnvIo> = {}): { io: EnvIo; out: string[]; err: string[] } {
  const [out, err] = [[] as string[], [] as string[]];
  return {
    io: {
      out: (line) => void out.push(line),
      err: (line) => void err.push(line),
      confirm: async () => {
        throw new Error("no question expected");
      },
      ...over,
    },
    out,
    err,
  };
}

/** A world with a temp home and a fake runner: every command "succeeds", so launchctl reports loaded. */
function world(): CliWorld {
  return {
    env: { HOMEAGENT_HOME: join(mkdtempSync(join(tmpdir(), "cli-main-")), "home"), PATH: "" },
    root: repoRoot(),
    run: () => ({ code: 0, stdout: "" }),
  };
}

test("--help and -h print top-level help to stdout and exit 0; config --help lists set", async () => {
  for (const flag of ["--help", "-h"]) {
    const t = io();
    expect(await runCli([flag], t.io, world())).toBe(0);
    expect(t.err).toEqual([]);
    const joined = t.out.join("\n");
    expect(joined).toContain("Usage: homeagent");
    expect(joined).toContain("config");
    expect(joined).toContain("key");
    expect(joined).toContain("doctor");
    expect(joined).toContain("service");
    expect(joined).toContain("device");
  }

  const sub = io();
  expect(await runCli(["config", "--help"], sub.io, world())).toBe(0);
  expect(sub.err).toEqual([]);
  expect(sub.out.join("\n")).toContain("set");
});

test("an unknown command prints an error and exits 1", async () => {
  const t = io();
  expect(await runCli(["nope"], t.io, world())).toBe(1);
  expect(t.err[0]).toMatch(/^error:/);
});

test("key routes to key-cli against HOMEAGENT_HOME", async () => {
  const t = io();
  const place = world();
  try {
    expect(await runCli(["key", "list"], t.io, place)).toBe(0);
    expect(t.out).toEqual(["none"]);
  } finally {
    rmSync(place.env.HOMEAGENT_HOME!, { recursive: true, force: true });
  }
});

test("doctor routes to ops/doctor.ts: one line per check, exit 1 when a check fails", async () => {
  const t = io();
  const place = world();
  try {
    expect(await runCli(["doctor"], t.io, place)).toBe(1); // the fake launchctl says the old label is loaded
    expect(t.err).toEqual([]);
    for (const line of t.out) expect(line).toMatch(/^(ok|failed|unknown) \S+ — /);
    expect(t.out.some((line) => line.startsWith(`failed ${OLD_LAUNCHD_LABEL} — loaded`))).toBe(true);
    expect(await runCli(["doctor", "extra"], t.io, place)).toBe(1);
    expect(t.err[0]).toMatch(/^error:/);
  } finally {
    rmSync(place.env.HOMEAGENT_HOME!, { recursive: true, force: true });
  }
});

test("service rejects anything but install|uninstall|status", async () => {
  const t = io();
  expect(await runCli(["service", "restart"], t.io, world())).toBe(1);
  expect(t.err[0]).toMatch(/^error:/);
});

test("device routes to the device command: pair prints only the token file, bare device exits 1", async () => {
  const t = io();
  const place = world();
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    expect(await runCli(["device", "pair", "board"], t.io, place)).toBe(0);
    expect(log.mock.calls[0]![0]).toMatch(/^paired board: token file .*board\.token /);
    expect(await runCli(["device"], t.io, place)).toBe(1);
    expect(t.err[0]).toContain("Usage: homeagent device");
  } finally {
    log.mockRestore();
    rmSync(place.env.HOMEAGENT_HOME!, { recursive: true, force: true });
  }
});

test("input with one argument exits 1 and prints its usage", async () => {
  const t = io();
  expect(await runCli(["input", "bedroom-sensor"], t.io, world())).toBe(1);
  expect(t.err.join("\n")).toContain("Usage: homeagent input");
});

test("ExitPromptError from readSecret or confirm exits 130 with nothing written", async () => {
  const place = world();
  const envFile = join(place.env.HOMEAGENT_HOME!, "env.json");
  try {
    const cancelled = new Error("User force closed the prompt");
    cancelled.name = "ExitPromptError";

    const abortedSecret = io({
      readSecret: async () => {
        throw cancelled;
      },
    });
    expect(await runCli(["config", "set", "GEMINI_API_KEY"], abortedSecret.io, place)).toBe(130);
    expect(abortedSecret.out).toEqual([]);
    expect(abortedSecret.err).toEqual([]);
    expect(existsSync(envFile)).toBe(false);

    const seeded = io({ readStdin: async () => "fake-secret-seed" });
    expect(await runCli(["config", "set", "GEMINI_API_KEY", "--stdin"], seeded.io, place)).toBe(0);
    const before = readFileSync(envFile, "utf8");

    const abortedConfirm = io({
      readStdin: async () => "fake-secret-next",
      confirm: async () => {
        throw cancelled;
      },
    });
    expect(await runCli(["config", "set", "GEMINI_API_KEY", "--stdin"], abortedConfirm.io, place)).toBe(130);
    expect(abortedConfirm.out).toEqual([]);
    expect(abortedConfirm.err).toEqual([]);
    expect(readFileSync(envFile, "utf8")).toBe(before);
  } finally {
    rmSync(place.env.HOMEAGENT_HOME!, { recursive: true, force: true });
  }
});

test("scripts/homeagent runs bun --no-env-file on cli/main.ts; a bad command exits 1 with error", async () => {
  const child = Bun.spawn(["bash", "scripts/homeagent", "nope"], { stdout: "pipe", stderr: "pipe" });
  expect(await child.exited).toBe(1);
  expect(await new Response(child.stderr).text()).toMatch(/^error:/);
});

test("C9: usage errors hide typed values with '***', drop excess-argument values, and keep Did you mean", async () => {
  const secret = "fake-argv-key-01";
  const cases: { argv: string[]; firstLine: string }[] = [
    { argv: [`-${secret}`], firstLine: "error: unknown option '***'" },
    { argv: ["config", "set", "GEMINI_API_KEY", `-${secret}`], firstLine: "error: unknown option '***'" },
    { argv: [secret], firstLine: "error: unknown command '***'" },
    {
      argv: ["key", "set", "MY_KEY", secret],
      firstLine: "error: too many arguments for 'set'. Expected 1 argument but got 2.",
    },
  ];
  for (const c of cases) {
    const t = io();
    expect(await runCli(c.argv, t.io, world())).toBe(1);
    expect(t.out).toEqual([]);
    expect(t.err.join("\n")).not.toContain(secret);
    expect(t.err[0]?.split("\n")[0]).toBe(c.firstLine);
  }

  const typo = io();
  expect(await runCli(["kye"], typo.io, world())).toBe(1);
  expect(typo.err.some((line) => line.includes("(Did you mean key?)"))).toBe(true);
});
