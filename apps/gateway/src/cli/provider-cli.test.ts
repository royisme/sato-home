// Purpose: proves `homeagent provider list` and `provider key <name>` (k-provstore-1) through `runCli`: the list shows
// each block's view and never a key; a key comes from a hidden prompt or stdin, never an argument, is checked as a
// save checks it ($ refused), and is written only while the block's address is the one just read. Every file is in a
// temporary directory; no pi runs.
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { EnvIo } from "./env-cli";
import { runCli } from "./main";
import { providerKeyCommand } from "./provider-cli";

const KEY = ["fixture", "cli", "key", "0001"].join("-");
const KEY2 = ["fixture", "cli", "key", "0002"].join("-");
/** A key that fits the name rule: 32 lowercase hex digits, built so no tracked file holds one. */
const HEX = ["0123456789abcdef", "fedcba9876543210"].join("");

const roots: string[] = [];
/** The CLI's stage lines go to the console (`createStageLog`); the spy keeps them for the key check. */
const consoleLines = spyOn(console, "log").mockImplementation(() => {});
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  consoleLines.mockClear();
});
afterAll(() => consoleLines.mockRestore());
const stageText = () => JSON.stringify(consoleLines.mock.calls);

function fixture(file: unknown | null = { providers: {
  custom: { api: "openai-completions", baseUrl: "https://llm.example.com/v1", apiKey: KEY, headers: { "x-extra": KEY }, models: [{ id: "m1" }, { id: "m2" }] },
  "minimax-cn": { models: [] },
} }) {
  const root = mkdtempSync(join(tmpdir(), "provider-cli-"));
  roots.push(root);
  const models = join(root, "agent", "models.json");
  mkdirSync(join(root, "agent"));
  mkdirSync(join(root, "home"));
  if (file !== null) writeFileSync(models, JSON.stringify(file));
  const out: string[] = [];
  const err: string[] = [];
  const io = (over: Partial<EnvIo> = {}): EnvIo => ({
    out: (line) => void out.push(line), err: (line) => void err.push(line), confirm: async () => false, ...over,
  });
  const run = (argv: string[], over: Partial<EnvIo> = {}) => runCli(["provider", ...argv], io(over), {
    env: { HOMEAGENT_HOME: join(root, "home") }, root: ".", piModels: models,
  });
  return { models, run, out, err, all: () => [...out, ...err].join("\n"), json: () => JSON.parse(readFileSync(models, "utf8")) };
}

test("provider list prints each block's view and never a key", async () => {
  const f = fixture();
  expect(await f.run(["list"])).toBe(0);
  expect(f.out).toEqual([
    "custom  api: openai-completions  baseUrl: https://llm.example.com/v1  key: set  models: m1, m2  headers  not called by the gateway: headers",
    "minimax-cn  api: anthropic-messages  baseUrl: https://api.minimaxi.com/anthropic  key: none  models: -  not called by the gateway: key from pi's login",
  ]);
  expect(f.all()).not.toContain(KEY);
  const none = fixture(null);
  expect(await none.run(["list"])).toBe(0);
  expect(none.out).toEqual(["none"]);
});

test("provider key takes the key from stdin or a hidden prompt, writes only it, and never prints it", async () => {
  const f = fixture();
  expect(await f.run(["key", "custom"], { readStdin: async () => `${KEY2}\n` })).toBe(0);
  expect(f.out).toEqual(["key set for custom; the gateway takes it at its next turn"]);
  expect(f.json().providers.custom.apiKey).toBe(KEY2);
  expect(f.json().providers.custom.headers).toEqual({ "x-extra": KEY });
  let asked = "";
  expect(await f.run(["key", "minimax-cn"], { readSecret: async (prompt) => { asked = prompt; return KEY; } })).toBe(0);
  expect(asked).toBe("key for minimax-cn");
  expect(f.json().providers["minimax-cn"]).toEqual({ models: [], apiKey: KEY });
  expect(f.all()).not.toContain(KEY2);
  expect(stageText()).toContain("provider_store");
  for (const secret of [KEY, KEY2]) expect(stageText()).not.toContain(secret);
});

test("provider key refuses a key in the arguments, a key with $, an unknown provider and a name that is not one, without echoing them", async () => {
  const f = fixture();
  const before = readFileSync(f.models, "utf8");
  expect(await f.run(["key", "custom", KEY2])).toBe(1);
  expect(await f.run(["key", "custom"], { readStdin: async () => "abc$def" })).toBe(1);
  expect(f.err.at(-1)).toBe("error: a key may not hold $");
  expect(await f.run(["key", "nobody"], { readStdin: async () => KEY2 })).toBe(1);
  expect(f.err.at(-1)).toBe("error: unknown provider");
  // A key pasted where the name goes fits the name rule; it is not echoed in a line or a stage call.
  expect(await f.run(["key", HEX], { readStdin: async () => KEY2 })).toBe(1);
  expect(f.err.at(-1)).toBe("error: unknown provider");
  expect(await f.run(["key", "custom", HEX])).toBe(1);
  expect(await f.run(["key", KEY2.toUpperCase()], { readStdin: async () => KEY2 })).toBe(1);
  expect(await f.run(["key", "custom"])).toBe(1);
  expect(f.err.at(-1)).toBe("no key for custom: run in a terminal or pipe it on stdin");
  expect(readFileSync(f.models, "utf8")).toBe(before);
  expect(f.all()).not.toContain(KEY2);
  expect(f.all()).not.toContain(KEY2.toUpperCase());
  expect(stageText()).not.toContain(KEY2);
  expect(f.all()).not.toContain(HEX);
  expect(stageText()).not.toContain(HEX);
});

test("provider key on a file pi refuses for a token pasted as a header name exits 1 and prints the token nowhere", async () => {
  // The reviewer's fixture (k-provstore-2): a letter-only key pasted as a header name, with the value null.
  const token = ["abcdefgh", "ijklmnop", "qrstuvwx"].join("");
  const f = fixture({ providers: { custom: { api: "openai-completions", baseUrl: "https://llm.example.com/v1", headers: { [token]: null }, models: [{ id: "m1" }] } } });
  const before = readFileSync(f.models);
  const stages: unknown[] = [];
  const io: EnvIo = { out: (line) => void f.out.push(line), err: (line) => void f.err.push(line), confirm: async () => false, readStdin: async () => KEY2 };
  const code = await providerKeyCommand("custom", io, {
    path: f.models, shell: { HOMEAGENT_HOME: join(dirname(f.models), "..", "home") }, onStage: (stage, fields) => void stages.push([stage, fields]),
  });
  expect(code).toBe(1);
  expect(f.err).toEqual(["error: pi would refuse models.json: a value breaks pi's rules (a number, a text or a list in it)"]);
  expect(readFileSync(f.models).equals(before)).toBe(true);
  expect(JSON.stringify(stages)).toContain("provider_store");
  for (const text of [f.all(), JSON.stringify(stages), stageText()]) expect(text).not.toContain(token);
  expect(f.all()).not.toContain(KEY2);
});
