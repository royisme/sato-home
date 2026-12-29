// The literal provider keys of pi's models.json (k-scrub-1): JSONC blocks, placeholders, a
// leading BOM, failed reads and a newly written key, against temporary files only.

import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProviderKeys } from "./provider-keys";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const temp = () => {
  const root = mkdtempSync(join(tmpdir(), "provider-keys-"));
  roots.push(root);
  return root;
};

test("the reader reads literal keys of skipped JSONC blocks and keeps the last good values through a failed reload", () => {
  const path = join(temp(), "models.json");
  const first = "faux_credential_for_gateway";
  const skipped = "faux_credential_for_task_only";
  writeFileSync(path, `{
    // A callable block and a task-only block with a plain key.
    "providers": {
      "bench-faux": { "api": "openai-completions", "baseUrl": "https://faux.example", "apiKey": "${first}", "models": [{"id":"tiny"}] },
      "task-faux": { "api": "unsupported", "apiKey": "${skipped}" },
      "variable-faux": { "apiKey": "$FAUX_PROVIDER_KEY" },
    },
  }`, { mode: 0o600 });
  const values = createProviderKeys(path);
  expect(new Set(values())).toEqual(new Set([first, skipped]));
  writeFileSync(path, "{");
  expect(new Set(values())).toEqual(new Set([first, skipped]));
});

test("a provider key of 32 hex, a uuid or <32 hex>.<16> counts, a placeholder word does not, and a new key is read next", () => {
  const path = join(temp(), "models.json");
  const hex32 = "0123456789abcdef0123456789abcdef";
  const uuid = "0a1b2c3d-4e5f-6a7b-8c9d-0e1f2a3b4c5d";
  const dotted = `${hex32}.abcdefghijklmnop`;
  const added = "aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW";
  const blocks = (keys: string[]) => `\uFEFF{"providers": {${keys.map((key, index) => `"p${index}": { "apiKey": "${key}" }`).join(",")}}}`;
  writeFileSync(path, blocks([hex32, uuid, dotted, "lm-studio", "not-needed"]), { mode: 0o600 });
  const values = createProviderKeys(path);
  expect(new Set(values())).toEqual(new Set([hex32, uuid, dotted]));
  writeFileSync(path, blocks([hex32, uuid, dotted, "lm-studio", "not-needed", added]), { mode: 0o600 });
  expect(new Set(values())).toEqual(new Set([hex32, uuid, dotted, added]));
});

test("a file that cannot be read is read once it can, with the same inode, size and mtime", () => {
  const path = join(temp(), "models.json");
  const key = "0123456789abcdef0123456789abcdef";
  writeFileSync(path, `{"providers":{"faux":{"apiKey":"${key}"}}}`, { mode: 0o600 });
  chmodSync(path, 0o000);
  const before = statSync(path);
  const values = createProviderKeys(path);
  expect(values()).toEqual([]);
  chmodSync(path, 0o600);
  const after = statSync(path);
  expect([after.ino, after.size, after.mtimeMs]).toEqual([before.ino, before.size, before.mtimeMs]);
  expect(values()).toEqual([key]);
});

test("after a good read a broken file keeps the last good keys and is read again when it can be read", () => {
  const path = join(temp(), "models.json");
  const first = "0123456789abcdef0123456789abcdef";
  const second = "fedcba9876543210fedcba9876543210";
  const doc = (key: string) => `{"providers":{"faux":{"apiKey":"${key}"}}}`;
  const stamp1 = new Date(1700000000000);
  const stamp2 = new Date(1700000005000);
  writeFileSync(path, doc(first), { mode: 0o600 });
  utimesSync(path, stamp1, stamp1);
  const values = createProviderKeys(path);
  expect(values()).toEqual([first]);
  writeFileSync(path, doc(second), { mode: 0o600 });
  utimesSync(path, stamp2, stamp2);
  const before = statSync(path);
  chmodSync(path, 0o000);
  expect(values()).toEqual([first]);
  chmodSync(path, 0o600);
  const after = statSync(path);
  expect([after.ino, after.size, after.mtimeMs]).toEqual([before.ino, before.size, before.mtimeMs]);
  expect(values()).toEqual([second]);
  writeFileSync(path, "{");
  expect(values()).toEqual([second]);
});

test("a changed PI_CODING_AGENT_DIR gives no key of the first directory through createProviderKeys()", () => {
  const previous = process.env.PI_CODING_AGENT_DIR;
  const firstDir = temp();
  const secondDir = temp();
  const key = "0123456789abcdef0123456789abcdef";
  writeFileSync(join(firstDir, "models.json"), `{"providers":{"faux":{"apiKey":"${key}"}}}`, { mode: 0o600 });
  try {
    process.env.PI_CODING_AGENT_DIR = firstDir;
    const values = createProviderKeys();
    expect(values()).toEqual([key]);
    process.env.PI_CODING_AGENT_DIR = secondDir;
    expect(values()).toEqual([]);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  }
});

test("a !command key and a 19-letter key do not count, a 20-letter key does", () => {
  const path = join(temp(), "models.json");
  const command = "!echo faux-credential-0123";
  const short = "abcdefghijklmnopqrs";
  const long = "abcdefghijklmnopqrst";
  const blocks = [command, short, long].map((key, index) => `"p${index}": { "apiKey": "${key}" }`).join(",");
  writeFileSync(path, `{"providers":{${blocks}}}`, { mode: 0o600 });
  expect(createProviderKeys(path)()).toEqual([long]);
});
