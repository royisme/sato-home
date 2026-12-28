// The srt profile lets pi take its auth lock beside the real auth.json.

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { piAuthLock } from "./sandbox";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A fresh temp directory; `auth` also creates a plain `.pi/agent/auth.json` in it. */
const temp = (auth = false): string => {
  const dir = mkdtempSync(join(tmpdir(), "pi-auth-lock-"));
  dirs.push(dir);
  if (auth) {
    mkdirSync(join(dir, ".pi/agent"), { recursive: true });
    writeFileSync(join(dir, ".pi/agent/auth.json"), "{}");
  }
  return dir;
};

const task = (home: string, envHome: string) => ({ cwd: home, root: home, home, env: { HOME: envHome } });

test("a plain auth.json takes its lock beside the resolved file", () => {
  const home = temp(true);
  expect(piAuthLock(task(home, "/tmp/fake-home"))).toBe(`${realpathSync(join(home, ".pi/agent/auth.json"))}.lock`);
});

test("a symlinked auth.json takes its lock beside the target, not the link", () => {
  const home = temp();
  const target = temp();
  mkdirSync(join(target, "dotfiles"), { recursive: true });
  writeFileSync(join(target, "dotfiles/auth.json"), "{}");
  mkdirSync(join(home, ".pi/agent"), { recursive: true });
  symlinkSync(join(target, "dotfiles/auth.json"), join(home, ".pi/agent/auth.json"));
  expect(piAuthLock(task(home, "/tmp/fake-home"))).toBe(`${realpathSync(join(target, "dotfiles/auth.json"))}.lock`);
});

test("task.home wins over env.HOME", () => {
  const home = temp(true);
  const envHome = temp(true);
  expect(piAuthLock(task(home, envHome))).toBe(`${realpathSync(join(home, ".pi/agent/auth.json"))}.lock`);
});
