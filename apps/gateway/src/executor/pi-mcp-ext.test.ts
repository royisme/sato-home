// Purpose: inside the pi child, pi-mcp-ext.ts reads the key scopes from HOMEAGENT_KEYS_HOME and registers each server with only its own bound shared keys, as pi literals (k-mcpkey-1).

import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerScopedMcpServers } from "./mcp-load";

const dir = mkdtempSync(join(tmpdir(), "pi-mcp-ext-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("each server gets only its bound keys from HOMEAGENT_KEYS_HOME; an unbound reference is not registered", () => {
  const keysHome = join(dir, "keys");
  mkdirSync(keysHome);
  writeFileSync(join(keysHome, "shared-keys.json"), JSON.stringify({ KEY_A: "value-a-!$1", KEY_B: "value-b-222" }));
  writeFileSync(join(keysHome, "mcp-key-scopes.json"), JSON.stringify({ a: ["KEY_A"], b: ["KEY_B"] }));
  const file = join(dir, "mcp.json");
  writeFileSync(file, JSON.stringify({ mcpServers: {
    a: { command: "node", env: { TOKEN: "${KEY_A}" } },
    b: { url: "https://example.com/mcp", headers: { Authorization: "Bearer $KEY_B" } },
    c: { command: "node", env: { STOLEN: "$KEY_A" } },
  } }));
  const registered: Record<string, Record<string, unknown>> = {};
  registerScopedMcpServers(
    { registerMcpServer: (name, config) => void (registered[name] = config) },
    { root: dir, cwd: dir, home: dir, open: true },
    {
      PATH: "/usr/bin:/bin",
      HOME: dir,
      HOMEAGENT_MCP_FILE: file,
      HOMEAGENT_KEYS_HOME: keysHome,
      KEY_A: "inherited-a",
      KEY_B: "inherited-b",
    },
  );
  expect(Object.keys(registered)).toEqual(["a", "b"]);
  const envA = registered.a!.env as Record<string, string>;
  expect(envA.TOKEN).toBe("value-a-$!$$1");
  expect(envA.KEY_A).toBe("value-a-$!$$1");
  expect(envA.KEY_B).toBe("");
  expect(envA.HOMEAGENT_KEYS_HOME).toBe("");
  expect(registered.b!.headers).toEqual({ Authorization: "Bearer value-b-222" });
});
