// The registry on fakes (s-verify-1): `verify` writes one result file per named case with `at`
// and the checkout's `head`, a thrown case is a fail, and the exit code is 0 only when no case
// failed. `/status` reads the same files, one line each, sorted by name.

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { anyFailed, readVerifyStates, verify, type VerifyDeps } from "./run";

const dirs: string[] = [];
const temporaryHome = () => {
  mkdirSync(".local", { recursive: true });
  const home = mkdtempSync(join(process.cwd(), ".local", "run-"));
  dirs.push(home);
  return home;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const NOW = Date.parse("2026-11-07T10:00:00Z");
const HEAD = "47e1a028e61202f76d899fd103e82a98ba9bc09b";

const deps = (home: string): VerifyDeps => ({
  home,
  now: () => NOW,
  timeZone: "America/Toronto",
  head: async () => HEAD,
  headAt: async () => NOW,
  alive: () => false,
  database: () => {
    throw new Error("no case here opens a database");
  },
  envValues: [],
  canary: async () => ({ ok: true, reason: "unused" }),
});

const writeTick = (home: string, tick: unknown): void =>
  writeFileSync(join(home, "tick.json"), JSON.stringify(tick));

test("verify writes each case file with at and head, and nothing failed", async () => {
  const home = temporaryHome();
  writeTick(home, { at: NOW - 20_000, jobs: {} });
  const results = await verify(["tick"], deps(home));
  expect(JSON.parse(readFileSync(join(home, "verify", "tick.json"), "utf8"))).toEqual(results.tick);
  expect(results.tick).toMatchObject({ status: "ok", at: NOW, head: HEAD });
  expect(anyFailed(results)).toBe(false);
});

test("a failed case is written too and fails the exit code", async () => {
  const home = temporaryHome();
  writeTick(home, { at: NOW - 120_000, jobs: {} });
  const results = await verify(["tick"], deps(home));
  expect(results.tick!.status).toBe("fail");
  expect(anyFailed(results)).toBe(true);
});

test("a case that throws is a fail with the error's message", async () => {
  const home = temporaryHome();
  // The log case hitting a `logs` that is a file: readFileSync throws ENOTDIR, not ENOENT
  // (s-fix-log-1 makes a missing file ok), so the case still throws and the registry fails it.
  writeFileSync(join(home, "logs"), "not a directory");
  const results = await verify(["log"], deps(home));
  expect(results.log!.status).toBe("fail");
  expect(results.log!.reason).toContain("gateway-");
});

test("an unknown verdict does not fail the exit code", () => {
  const base = { at: NOW, head: HEAD, reason: "" };
  expect(anyFailed({ log: { ...base, status: "unknown" } })).toBe(false);
});

test("readVerifyStates lists the case files sorted by name and skips what does not read", () => {
  const home = temporaryHome();
  const dir = join(home, "verify");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "tick.json"), JSON.stringify({ status: "ok", at: NOW, reason: "" }));
  // A status the registry no longer knows (a file an older build wrote) is left out until the
  // next run rewrites it (r-money-6): no migration, no `/status` line.
  writeFileSync(join(dir, "canary.json"), JSON.stringify({ status: "gone", at: NOW, reason: "" }));
  writeFileSync(join(dir, "broken.json"), "{not json");
  expect(readVerifyStates(home)).toEqual([{ name: "tick", status: "ok" }]);
  expect(readVerifyStates(join(home, "nowhere"))).toEqual([]);
});
