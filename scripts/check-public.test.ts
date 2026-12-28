// Proves the public-safety check flags home paths, emails, key-shaped tokens, and any reintroduction of noncommercial code.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dir, "check-public.ts");

const check = (...paths: string[]) => {
  const proc = Bun.spawnSync(["bun", script, ...paths], { stdout: "pipe", stderr: "pipe" });
  return { code: proc.exitCode, err: new TextDecoder().decode(proc.stderr) };
};

// Built by concatenation so this test file stays short of the patterns it checks for.
const HOME = "/Users/" + "bob";
const EMAIL = "bob@" + "corp.dev";
const KEY = "sk-" + "abcdefghij".repeat(4);
const EXTERNAL_EMAIL = "licenses@" + "openbot.run";
const NONCOMMERCIAL_NOTICE = "PolyForm" + " Noncommercial 1.0.0";

let dir: string;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});

test("flags a real home path, email, and key-shaped token with file:line: kind", () => {
  dir = mkdtempSync(join(tmpdir(), "check-public-"));
  const bad = join(dir, "leak.txt");
  writeFileSync(bad, [`${HOME}/notes.md`, `contact ${EMAIL}`, `token ${KEY}`, "clean line"].join("\n") + "\n");
  const { code, err } = check(bad);
  expect(code).toBe(1);
  expect(err).toContain("leak.txt:1: home");
  expect(err).toContain("leak.txt:2: email");
  expect(err).toContain("leak.txt:3: key");
});

test("alice-style fakes and short samples pass", () => {
  dir = mkdtempSync(join(tmpdir(), "check-public-"));
  const good = join(dir, "clean.txt");
  writeFileSync(good, ["/Users/alice/notes.md", "alice@example.com", "sk-short", "nothing here"].join("\n") + "\n");
  expect(check(good).code).toBe(0);
});

// Writes `text` to `parts` under a fresh temp directory and returns the file's path.
const fileAt = (parts: string[], text: string): string => {
  dir = mkdtempSync(join(tmpdir(), "check-public-"));
  mkdirSync(join(dir, ...parts.slice(0, -1)), { recursive: true });
  const path = join(dir, ...parts);
  writeFileSync(path, text);
  return path;
};

test("refuses any reintroduced file under apps/webui/openbot/", () => {
  const path = fileAt(["apps", "webui", "open" + "bot", "LICENSE"], "clean text\n");
  const { code, err } = check(path);
  expect(code).toBe(1);
  expect(err).toContain("noncommercial-path");
});

test("refuses PolyForm Noncommercial notice inside apps/ source files", () => {
  const path = fileAt(["apps", "webui", "src", "copied.ts"], `// Licensed under ${NONCOMMERCIAL_NOTICE}\n`);
  const { code, err } = check(path);
  expect(code).toBe(1);
  expect(err).toContain("noncommercial-license");
});

test("flags non-example email addresses anywhere in the repository", () => {
  const path = fileAt(["apps", "webui", "src", "api.ts"], `const to = "mailto:${EXTERNAL_EMAIL}";\n`);
  const { code, err } = check(path);
  expect(code).toBe(1);
  expect(err).toContain("api.ts:1: email");
});
