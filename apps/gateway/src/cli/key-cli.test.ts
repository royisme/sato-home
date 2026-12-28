// Purpose: proves `homeagent key` through `runCli` manages shared-keys.json without argv secrets, enforces min length, copies ENV_KEYS with `--from`, refuses `--stdin` with `--from` or a broken file, and never prints any value (r-hacli-1).

import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveEnvFile } from "../config/env-store";
import type { EnvIo } from "./env-cli";
import { runCli } from "./main";

const SECRET_A = "shared-value-" + "alpha-01";
const SECRET_B = "shared-value-" + "bravo-02";

const dirs: string[] = [];
const makeHome = () => {
  const dir = mkdtempSync(join(tmpdir(), "key-cli-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const run = (argv: string[], io: EnvIo, env: Record<string, string | undefined>) =>
  runCli(["key", ...argv], io, { env, root: "." });

function fakeIo(over: Partial<EnvIo> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const io: EnvIo = {
    out: (line) => void out.push(line),
    err: (line) => void err.push(line),
    confirm: async () => false,
    ...over,
  };
  return { io, out, err, all: () => [...out, ...err].join("\n") };
}

test("set from --stdin, list sorted names only, and rm remove a shared key without printing values", async () => {
  const home = makeHome();
  const env = { HOMEAGENT_HOME: home };

  const empty = fakeIo();
  expect(await run(["list"], empty.io, env)).toBe(0);
  expect(empty.out).toEqual(["none"]);

  const setB = fakeIo({ readStdin: async () => `${SECRET_B}\n` });
  expect(await run(["set", "ZULU_KEY", "--stdin"], setB.io, env)).toBe(0);
  expect(setB.out[0]).toContain("shared ZULU_KEY; applies on the next gateway start");
  expect(setB.all()).not.toContain(SECRET_B);

  let promptSeen = "";
  const setA = fakeIo({
    readSecret: async (prompt) => {
      promptSeen = prompt;
      return SECRET_A;
    },
  });
  expect(await run(["set", "ALPHA_KEY"], setA.io, env)).toBe(0);
  expect(promptSeen).toBe("ALPHA_KEY");
  expect(setA.all()).not.toContain(SECRET_A);

  const file = join(home, "shared-keys.json");
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ ZULU_KEY: SECRET_B, ALPHA_KEY: SECRET_A });

  const listed = fakeIo();
  expect(await run(["list"], listed.io, env)).toBe(0);
  expect(listed.out).toEqual(["ALPHA_KEY", "ZULU_KEY"]);
  expect(listed.all()).not.toContain(SECRET_A);
  expect(listed.all()).not.toContain(SECRET_B);

  const rmOk = fakeIo();
  expect(await run(["rm", "ALPHA_KEY"], rmOk.io, env)).toBe(0);
  expect(rmOk.out[0]).toContain("removed ALPHA_KEY; applies on the next gateway start");
  expect(rmOk.all()).not.toContain(SECRET_A);

  const rmMissing = fakeIo();
  expect(await run(["rm", "ALPHA_KEY"], rmMissing.io, env)).toBe(0);
  expect(rmMissing.out).toEqual(["ALPHA_KEY was not shared"]);
});

test("a value in argv, both --stdin and --from, and a short value are refused without writing or printing the value", async () => {
  const home = makeHome();
  const env = { HOMEAGENT_HOME: home };

  const inArgv = fakeIo();
  expect(await run(["set", "MY_KEY", SECRET_A], inArgv.io, env)).toBe(1);
  expect(inArgv.err[0]).toMatch(/^error:/);
  expect(inArgv.all()).not.toContain(SECRET_A);
  expect(existsSync(join(home, "shared-keys.json"))).toBe(false);

  const bothFlags = fakeIo({ readStdin: async () => SECRET_A });
  expect(await run(["set", "MY_KEY", "--stdin", "--from", "GEMINI_API_KEY"], bothFlags.io, env)).toBe(1);
  expect(bothFlags.err[0]).toMatch(/^error:/);
  expect(bothFlags.all()).not.toContain(SECRET_A);
  expect(existsSync(join(home, "shared-keys.json"))).toBe(false);

  const tooShort = fakeIo({ readStdin: async () => "short7\n" });
  expect(await run(["set", "MY_KEY", "--stdin"], tooShort.io, env)).toBe(1);
  expect(tooShort.err[0]).toBe(
    "A shared key is at least 8 characters, because a shorter value cannot be found and replaced in a program's output.",
  );
  expect(tooShort.all()).not.toContain("short7");
  expect(existsSync(join(home, "shared-keys.json"))).toBe(false);
});

test("--from copies a set host key from ENV_KEYS and refuses an unset or unknown host key", async () => {
  const home = makeHome();
  saveEnvFile({ OMNIVOICE_API_KEY: SECRET_A }, home);
  const env = { HOMEAGENT_HOME: home };

  const copied = fakeIo();
  expect(await run(["set", "OMNIVOICE_API_KEY", "--from", "OMNIVOICE_API_KEY"], copied.io, env)).toBe(0);
  expect(copied.all()).not.toContain(SECRET_A);
  expect(JSON.parse(readFileSync(join(home, "shared-keys.json"), "utf8"))).toEqual({
    OMNIVOICE_API_KEY: SECRET_A,
  });

  const unset = fakeIo();
  expect(await run(["set", "OTHER_KEY", "--from", "FISH_AUDIO_API_KEY"], unset.io, env)).toBe(1);
  expect(JSON.parse(readFileSync(join(home, "shared-keys.json"), "utf8"))).toEqual({
    OMNIVOICE_API_KEY: SECRET_A,
  });

  const unknown = fakeIo();
  expect(await run(["set", "OTHER_KEY", "--from", "NOT_IN_ENV_KEYS"], unknown.io, { ...env, NOT_IN_ENV_KEYS: SECRET_B })).toBe(1);
  expect(unknown.all()).not.toContain(SECRET_B);
});

test("list, set and rm on a broken file refuse with exit 1 and leave the file intact", async () => {
  const home = makeHome();
  const env = { HOMEAGENT_HOME: home };
  const file = join(home, "shared-keys.json");
  const brokenRaw = "{ broken";
  writeFileSync(file, brokenRaw, "utf8");

  for (const args of [
    ["list"],
    ["set", "MY_KEY", "--stdin"],
    ["rm", "MY_KEY"],
  ]) {
    const t = fakeIo({ readStdin: async () => SECRET_A });
    expect(await run(args, t.io, env)).toBe(1);
    expect(t.err).toEqual(["~/.homeagent/shared-keys.json does not read; fix or delete it."]);
    expect(t.all()).not.toContain(SECRET_A);
    expect(readFileSync(file, "utf8")).toBe(brokenRaw);
  }
});
