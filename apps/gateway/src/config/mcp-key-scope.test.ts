// Purpose: the per-server MCP key scope store (k-mcpkey-1) loads and saves exact server -> key bindings, fails closed on any malformed entry, and hands a server only the shared keys bound to it.

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  allowedKeysForServer, loadMcpKeyScopes, mcpKeyScopeProblem, readSharedKeysRaw, resolveScopedKeys, saveMcpKeyScopes,
} from "./mcp-key-scope";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const tempHome = () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-key-scope-"));
  dirs.push(dir);
  return dir;
};

const writeScopes = (home: string, text: string) => writeFileSync(join(home, "mcp-key-scopes.json"), text);

test("a missing file binds nothing and is not broken", () => {
  expect(loadMcpKeyScopes(tempHome())).toEqual({ scopes: {}, broken: false });
});

test("a saved file loads back unchanged, with mode 600 in a 700 directory", () => {
  const home = join(tempHome(), "nested");
  const scopes = { "notion-api": ["NOTION_TOKEN"], "gh.v2": ["GH_TOKEN", "GH_HOST_KEY"] };
  saveMcpKeyScopes(scopes, home);
  expect(statSync(join(home, "mcp-key-scopes.json")).mode & 0o777).toBe(0o600);
  expect(statSync(home).mode & 0o777).toBe(0o700);
  expect(loadMcpKeyScopes(home)).toEqual({ scopes, broken: false });
  expect(JSON.parse(readFileSync(join(home, "mcp-key-scopes.json"), "utf8"))).toEqual(scopes);
});

test("malformed JSON, a wildcard, a bad name, a kept name or a repeated key fails closed", () => {
  const broken = [
    "{ not json",
    "[]",
    JSON.stringify({ "*": ["KEY_A"] }),
    JSON.stringify({ a: ["*"] }),
    JSON.stringify({ "a b": ["KEY_A"] }),
    JSON.stringify({ a: ["lower"] }),
    JSON.stringify({ a: ["PATH"] }),
    JSON.stringify({ a: "KEY_A" }),
    JSON.stringify({ a: ["KEY_A", "KEY_A"] }),
    JSON.stringify({ ok: ["KEY_A"], bad: ["HOME"] }),
  ];
  for (const text of broken) {
    const home = tempHome();
    writeScopes(home, text);
    expect([text, loadMcpKeyScopes(home)]).toEqual([text, { scopes: {}, broken: true }]);
  }
});

test("save refuses a wildcard, a bad name or a kept name and writes nothing", () => {
  const home = tempHome();
  expect(() => saveMcpKeyScopes({ "*": ["KEY_A"] }, home)).toThrow("not a valid MCP server name");
  expect(() => saveMcpKeyScopes({ a: ["*"] }, home)).toThrow("not a valid key name");
  expect(() => saveMcpKeyScopes({ a: ["TMPDIR"] }, home)).toThrow("host runtime variable");
  expect(loadMcpKeyScopes(home)).toEqual({ scopes: {}, broken: false });
  expect(mcpKeyScopeProblem("server_1", ["KEY_A"])).toBeUndefined();
});

test("a server gets only the shared keys bound to its exact name", () => {
  const scopes = { a: ["KEY_A"], b: ["KEY_B", "KEY_MISSING"] };
  const shared = { KEY_A: "value-a-123", KEY_B: "value-b-123", KEY_C: "value-c-123" };
  expect([...allowedKeysForServer(scopes, "a")]).toEqual(["KEY_A"]);
  expect([...allowedKeysForServer(scopes, "A")]).toEqual([]);
  expect([...allowedKeysForServer(scopes, "constructor")]).toEqual([]);
  expect([...allowedKeysForServer(undefined, "a")]).toEqual([]);
  expect(resolveScopedKeys(shared, allowedKeysForServer(scopes, "a"))).toEqual({ KEY_A: "value-a-123" });
  expect(resolveScopedKeys(shared, allowedKeysForServer(scopes, "b"))).toEqual({ KEY_B: "value-b-123" });
  expect(resolveScopedKeys(shared, allowedKeysForServer(scopes, "c"))).toEqual({});
});

test("the shared-key reader keeps a valid file and gives nothing for a missing or broken one", () => {
  const home = tempHome();
  expect(readSharedKeysRaw(home)).toEqual({});
  writeFileSync(join(home, "shared-keys.json"), JSON.stringify({ KEY_A: "value-a-123" }));
  expect(readSharedKeysRaw(home)).toEqual({ KEY_A: "value-a-123" });
  writeFileSync(join(home, "shared-keys.json"), JSON.stringify({ KEY_A: "value-a-123", KEY_B: "short" }));
  expect(readSharedKeysRaw(home)).toEqual({});
  writeFileSync(join(home, "shared-keys.json"), "{ not json");
  expect(readSharedKeysRaw(home)).toEqual({});
});
