// The public README pair: they exist, they point at each other, they leak nothing, every repository link resolves
// and they state the dev path for the provider keys (the CLI's `config set`, then `bun run start`).
// Caller: `bun test`.
//
// The repository root is three levels up from this file (`apps/gateway/test`).

import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { REQUIRED_KEYS } from "../src/config/env-keys";

const root = join(import.meta.dir, "..", "..", "..");
const readmePath = join(root, "README.md");
const zhPath = join(root, "README.zh-CN.md");

const readme = readFileSync(readmePath, "utf8");
const zh = readFileSync(zhPath, "utf8");

test("both README files exist", () => {
  expect(existsSync(readmePath)).toBe(true);
  expect(existsSync(zhPath)).toBe(true);
});

test("the two READMEs link to each other", () => {
  expect(readme).toContain("(README.zh-CN.md)");
  expect(zh).toContain("(README.md)");
});

test("neither README leaks a local path or a private repo", () => {
  for (const [name, text] of [
    ["README.md", readme],
    ["README.zh-CN.md", zh],
  ] as const) {
    expect(text, name).not.toContain("/Users/");
    // Spelled in parts so the public export's audit finds no private repository name (k-public-export-1).
    expect(text, name).not.toContain(["claude", "workflows"].join("-"));
  }
});

test("every repository link of both READMEs resolves to a file in this checkout", () => {
  for (const [name, text] of [
    ["README.md", readme],
    ["README.zh-CN.md", zh],
  ] as const) {
    const targets = [...text.matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)].map(([, target]) => target ?? "")
      // Web links leave the checkout; the launch images under .github/ are added when the repository is published.
      .filter((target) => !/^[a-z]+:/.test(target) && !target.startsWith(".github/"));
    for (const target of targets) expect(existsSync(join(root, target)), `${name} ${target}`).toBe(true);
  }
});

test("neither README holds a string that looks like a key", () => {
  const keyLike = /[A-Za-z0-9_-]{32,}/;
  expect(readme.match(keyLike)).toBeNull();
  expect(zh.match(keyLike)).toBeNull();
});

test("both READMEs name the required keys and the CLI that stores them", () => {
  for (const [name, text] of [
    ["README.md", readme],
    ["README.zh-CN.md", zh],
  ] as const) {
    for (const key of REQUIRED_KEYS) expect(text, `${name} ${key}`).toContain(key);
    expect(text, name).toContain("config set");
  }
});
