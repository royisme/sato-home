// Purpose: proves shared-keys store validates key names, isolates a broken store to empty with broken=true, and writes mode 600 with no backups under a temp directory.

import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSharedKeys, saveSharedKeys, SECRET_VALUE_MIN, sharedKeyNameProblem } from "./shared-keys";

const dirs: string[] = [];
const makeHome = () => {
  const dir = mkdtempSync(join(tmpdir(), "shared-keys-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("sharedKeyNameProblem admits valid names including host names and refuses lowercase, PATH and >64 chars", () => {
  expect(sharedKeyNameProblem("OMNIVOICE_API_KEY")).toBeUndefined();
  expect(sharedKeyNameProblem("A")).toBeUndefined();
  expect(sharedKeyNameProblem("A".repeat(64))).toBeUndefined();

  expect(sharedKeyNameProblem("lower_key")).toBeDefined();
  expect(sharedKeyNameProblem("PATH")).toBeDefined();
  expect(sharedKeyNameProblem("HOME")).toBeDefined();
  expect(sharedKeyNameProblem("TMPDIR")).toBeDefined();
  expect(sharedKeyNameProblem("LANG")).toBeDefined();
  expect(sharedKeyNameProblem("A".repeat(65))).toBeDefined();
  expect(sharedKeyNameProblem("")).toBeDefined();
  expect(sharedKeyNameProblem("1ABC")).toBeDefined();
});

test("a missing file returns empty keys and broken=false", () => {
  const home = makeHome();
  expect(loadSharedKeys(home)).toEqual({ keys: {}, broken: false });
});

test("a broken file, non-object JSON, bad key name or short value returns broken=true and shares nothing", () => {
  const cases = [
    "{not json",
    "[]",
    "null",
    JSON.stringify({ bad_name: "value-1234" }),
    JSON.stringify({ PATH: "value-1234" }),
    JSON.stringify({ SHORT_KEY: "1234567" }),
    JSON.stringify({ NUM_VAL: 12345678 }),
  ];
  for (const content of cases) {
    const home = makeHome();
    writeFileSync(join(home, "shared-keys.json"), content, "utf8");
    expect(loadSharedKeys(home)).toEqual({ keys: {}, broken: true });
  }
});

test("saveSharedKeys writes mode 600 with no backup files and loads back cleanly", () => {
  const home = makeHome();
  const value = "demo-shared-" + "secret-8";
  expect(value.length).toBeGreaterThanOrEqual(SECRET_VALUE_MIN);
  saveSharedKeys({ OMNIVOICE_API_KEY: value }, home);
  const file = join(home, "shared-keys.json");
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(readdirSync(home)).toEqual(["shared-keys.json"]);
  expect(existsSync(join(home, "backups"))).toBe(false);
  expect(loadSharedKeys(home)).toEqual({ keys: { OMNIVOICE_API_KEY: value }, broken: false });

  // Ensure default-parameter call uses the test preload's temp HOMEAGENT_HOME safely.
  mkdirSync(process.env.HOMEAGENT_HOME!, { recursive: true });
  expect(loadSharedKeys()).toEqual({ keys: {}, broken: false });
});
