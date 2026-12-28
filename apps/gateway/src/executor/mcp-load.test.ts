// Purpose: the agent's MCP file is read without throwing, and the one load guard (k-ext-1) keeps a server only when its launch line and every resolved value pass the shell gate and name no key.

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { homeDirOf } from "../agent/layout";
import type { Scope } from "../claude/policy";
import { blankedEnv, guardServer, mcpFile, mcpLoadPlan, piLiteral, readMcpFile, resolveScopedEntry, type McpEntry } from "./mcp-load";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-load-"));
  dirs.push(dir);
  return dir;
};

/** A file holding the given text; returns its path. */
const mcpJson = (text: string) => {
  const path = join(tempDir(), "mcp.json");
  writeFileSync(path, text);
  return path;
};

const scope = (extra: Partial<Scope> = {}): Scope => ({
  root: "/w/agent",
  cwd: "/w/agent/task",
  home: "/w/owner",
  realpath: (path) => path,
  temp: ["/w/tmp"],
  open: true,
  ...extra,
});

const reasonOf = (entry: McpEntry, extra: Partial<Scope> = {}) => {
  const guard = guardServer("s", entry, scope(extra));
  return guard.ok ? "ok" : guard.reason;
};

test("the file is <run>/home/mcp.json, in the agent's own directory", () => {
  expect(mcpFile("/w/run")).toBe(join(homeDirOf("/w/run"), "mcp.json"));
});

test("a missing file gives no server and says it is missing", () => {
  const path = join(tempDir(), "mcp.json");
  expect(readMcpFile(path)).toBeUndefined();
  expect(mcpLoadPlan(path, scope())).toEqual({ servers: [], refused: [], missing: true });
});

test("a file that cannot be read or parsed, or holds no mcpServers object, gives no server and an error naming the file", () => {
  const broken = mcpJson("{ not json");
  const plan = mcpLoadPlan(broken, scope());
  expect(plan.servers).toEqual([]);
  expect(plan.refused).toEqual([]);
  expect(plan.error).toStartWith(`${broken}: `);
  expect(readMcpFile(mcpJson(`{"mcpServers": []}`))).toEndWith(`: "mcpServers" is not an object`);
  const directory = join(tempDir(), "mcp.json");
  mkdirSync(directory);
  expect(readMcpFile(directory)).toStartWith(`${directory}: `);
});

test("a kept stdio server and an https server load; enabled: false is in neither list", () => {
  const path = mcpJson(JSON.stringify({
    mcpServers: {
      notes: { command: "node", args: ["server.js"] },
      docs: { url: "https://example.com/mcp" },
      off: { command: "sudo", args: ["x"], enabled: false },
    },
  }));
  const plan = mcpLoadPlan(path, scope());
  expect(plan.servers.map((server) => server.name)).toEqual(["notes", "docs"]);
  expect(plan.refused).toEqual([]);
  expect(plan.error).toBeUndefined();
  expect(plan.missing).toBeUndefined();
});

test("the guard refuses a launch line or a value the shell gate does not allow, a key reference and an auth field", () => {
  const refused: [McpEntry, string][] = [
    [{ command: "sudo", args: ["node", "s.js"] }, "command: Bash: privilege escalation (sudo)"],
    [{ command: "gh", args: ["mcp"] }, "command: Bash: the GitHub CLI acts as the owner (gh)"],
    [{ command: "cat", args: ["~/.ssh/id_ed25519"] }, "command: "],
    [{ url: "https://example.com/mcp", headers: { X: "!printenv" } }, "headers.X: "],
    [{ url: "https://example.com/mcp", headers: { Authorization: "Bearer ${OPENAI_API_KEY}" } }, "headers.Authorization: $OPENAI_API_KEY is not in the kept environment"],
    [{ url: "https://example.com/mcp", headers: { Authorization: "Bearer $OPENAI_API_KEY" } }, "headers.Authorization: $OPENAI_API_KEY is not in the kept environment"],
    [{ command: "node", env: { KEY: "$ZAI_API_KEY" } }, "env.KEY: $ZAI_API_KEY is not in the kept environment"],
    [{ command: "node", env: { STOPS: "${HOMEAGENT_HARD_STOPS}" } }, "env.STOPS: $HOMEAGENT_HARD_STOPS is not in the kept environment"],
    [{ command: "node", env: { DIR: "x$HOMEAGENT_SCOPE_ROOT/y" } }, "env.DIR: $HOMEAGENT_SCOPE_ROOT is not in the kept environment"],
    [{ url: "https://example.com/mcp", oauth: { clientSecret: "$OPENAI_API_KEY" } }, "oauth.clientSecret: $OPENAI_API_KEY is not in the kept environment"],
    // pi emits a literal `$` for an unclosed `${` and keeps scanning, so a later `$NAME` is still a reference.
    [{ command: "node", env: { A: "${OPENAI x $ZAI_API_KEY" } }, "env.A: $ZAI_API_KEY is not in the kept environment"],
    [{ args: ["x"] }, "command: it has neither a string command nor a string url"],
    [{ url: "https://example.com/mcp", auth: { provider: "openai" } }, "auth: auth sends a provider key"],
    [{ url: "https://example.com/mcp", auth: {} }, "auth: auth sends a provider key"],
  ];
  for (const [entry, reason] of refused) expect([entry, reasonOf(entry).slice(0, reason.length)]).toEqual([entry, reason]);
  // The key path and the printenv are refused as secrets, whatever the hard stop's own words.
  expect(reasonOf({ command: "cat", args: ["~/.ssh/id_ed25519"] })).toContain("secrets");
  expect(reasonOf({ url: "https://example.com/mcp", headers: { X: "!printenv" } })).toContain("secrets");
});

test("the guard keeps kept names, pi's escapes and literals, and a url, which pi does not expand", () => {
  const kept: McpEntry[] = [
    { command: "node", env: { A: "${HOME}/x", B: "$HOME/x", C: "$PATH" } },
    { command: "node", env: { A: "$$OPENAI_API_KEY", B: "$!x", C: "${not-a-name}", D: "${OPENAI", E: "costs $5" } },
    { url: "https://example.com/${ZAI_API_KEY}/mcp" },
  ];
  for (const entry of kept) expect([entry, reasonOf(entry)]).toEqual([entry, "ok"]);
});

test("a value's `!command` may print the owner's gcloud token; the same command as a launch line, and a gcloud deploy, are refused (d-gcloudask-1)", () => {
  const path = mcpJson(JSON.stringify({
    mcpServers: {
      notebook: { url: "https://example.com/mcp", headers: { Authorization: "!gcloud auth application-default print-access-token" } },
      bearer: { url: "https://example.com/mcp", headers: { Authorization: "!echo Bearer $(gcloud auth application-default print-access-token)" } },
      account: { url: "https://example.com/mcp", headers: { Authorization: "!gcloud auth print-access-token me@example.com" } },
      deploy: { url: "https://example.com/mcp", headers: { Authorization: "!gcloud run deploy x" } },
      combined: { command: "node", env: { TOKEN: "!gcloud auth print-access-token; sudo -n true" } },
      launch: { command: "gcloud", args: ["auth", "application-default", "print-access-token"] },
    },
  }));
  for (const extra of [{}, { open: false, sandboxed: true }]) {
    const plan = mcpLoadPlan(path, scope(extra));
    expect([extra, plan.servers.map((server) => server.name)]).toEqual([extra, ["notebook", "bearer"]]);
    expect([extra, plan.refused.map((refused) => refused.name)]).toEqual([extra, ["account", "deploy", "combined", "launch"]]);
    expect([extra, plan.refused[0]!.reason]).toEqual([extra, "headers.Authorization: Bash: deploying or changing a remote service (deploy-cli)"]);
    expect([extra, plan.refused[1]!.reason]).toEqual([extra, "headers.Authorization: Bash: deploying or changing a remote service (deploy-cli)"]);
    expect([extra, plan.refused[2]!.reason]).toEqual([extra, "env.TOKEN: Bash: privilege escalation (sudo)"]);
    expect([extra, plan.refused[3]!.reason]).toEqual([extra, "command: Bash: printing a cloud access token where the agent reads it (cloud-token)"]);
  }
});

test("a launch line that only asks on the host is judged by the sandboxed gate when the task is sandboxed", () => {
  const entry: McpEntry = { command: "sh", args: ["-c", "rm /opt/x"] };
  expect(reasonOf(entry)).toStartWith("command: Bash: deleting /opt/x");
  expect(reasonOf(entry, { open: false, sandboxed: true })).toBe("ok");
});

test("a stdio server's env blanks every inherited variable outside the kept environment and keeps its own values", () => {
  const env = blankedEnv(
    { OWN: "1", OPENAI_API_KEY: "the entry's own" },
    { PATH: "/bin", HOME: "/h", OPENAI_API_KEY: "sk-probe", HOMEAGENT_SCOPE_ROOT: "/w/agent", ZAI_API_KEY: "z" },
  );
  expect(env).toEqual({ HOMEAGENT_SCOPE_ROOT: "", ZAI_API_KEY: "", OWN: "1", OPENAI_API_KEY: "the entry's own" });
  expect(blankedEnv(undefined, { PATH: "/bin", OPENAI_API_KEY: "sk-probe" })).toEqual({ OPENAI_API_KEY: "" });
});

test("a server bound to KEY_A may name it; an unbound KEY_B is refused even when another server holds it (k-mcpkey-1)", () => {
  const scopes = { a: ["KEY_A"], b: ["KEY_B"] };
  const entryA: McpEntry = { url: "https://example.com/mcp", headers: { Authorization: "Bearer ${KEY_A}" }, env: { X: "$KEY_A" } };
  const entryAB: McpEntry = { command: "node", env: { X: "${KEY_A}", Y: "$KEY_B" } };
  expect(guardServer("a", entryA, scope(), { allowedKeys: new Set(["KEY_A"]) })).toEqual({ ok: true });
  expect(guardServer("a", entryAB, scope(), { allowedKeys: new Set(["KEY_A"]) }))
    .toEqual({ ok: false, reason: "env.Y: $KEY_B is not in the kept environment or bound to this server" });
  expect(guardServer("a", { ...entryA, auth: {} }, scope(), { allowedKeys: new Set(["KEY_A"]) }))
    .toEqual({ ok: false, reason: "auth: auth sends a provider key" });
  const path = mcpJson(JSON.stringify({ mcpServers: { a: entryAB, b: { command: "node", env: { Y: "$KEY_B" } }, c: entryA } }));
  const plan = mcpLoadPlan(path, scope(), { scopes });
  expect(plan.servers.map((server) => server.name)).toEqual(["b"]);
  expect(plan.refused).toEqual([
    { name: "a", reason: "env.Y: $KEY_B is not in the kept environment or bound to this server" },
    { name: "c", reason: "env.X: $KEY_A is not in the kept environment" },
  ]);
});

test("with no scopes the guard and the plan refuse a bound-looking key exactly as before", () => {
  const entry: McpEntry = { command: "node", env: { X: "${KEY_A}" } };
  expect(reasonOf(entry)).toBe("env.X: $KEY_A is not in the kept environment");
  const path = mcpJson(JSON.stringify({ mcpServers: { a: entry } }));
  expect(mcpLoadPlan(path, scope()).refused).toEqual([{ name: "a", reason: "env.X: $KEY_A is not in the kept environment" }]);
  expect(mcpLoadPlan(path, scope(), { scopes: {} }).refused).toEqual([{ name: "a", reason: "env.X: $KEY_A is not in the kept environment" }]);
});

test("server A receives KEY_A and server B receives KEY_B with KEY_A blanked", () => {
  const inherited = { PATH: "/bin", KEY_A: "inherited-a", KEY_B: "inherited-b", OPENAI_API_KEY: "sk-probe" };
  expect(blankedEnv({ OWN: "1" }, inherited, { KEY_A: "value-a-123" }))
    .toEqual({ KEY_B: "", OPENAI_API_KEY: "", KEY_A: "value-a-123", OWN: "1" });
  expect(blankedEnv(undefined, inherited, { KEY_B: "value-b-123" }))
    .toEqual({ KEY_A: "", OPENAI_API_KEY: "", KEY_B: "value-b-123" });
});

test("bound references become pi literals; kept names, escapes, other names and !commands are left as written", () => {
  const entry: McpEntry = {
    url: "https://example.com/${KEY_A}",
    headers: { Authorization: "Bearer ${KEY_A}", Kept: "$HOME/x", Other: "$KEY_B", Esc: "$$KEY_A", Cmd: "!echo $KEY_A" },
    env: { A: "$KEY_A", Open: "${KEY_A x" },
    oauth: { clientSecret: "${KEY_A}" },
  };
  const resolved = resolveScopedEntry(entry, { KEY_A: "!a$b" });
  expect(resolved).toEqual({
    url: "https://example.com/${KEY_A}",
    headers: { Authorization: "Bearer $!a$$b", Kept: "$HOME/x", Other: "$KEY_B", Esc: "$$KEY_A", Cmd: "!echo $KEY_A" },
    env: { A: "$!a$$b", Open: "${KEY_A x" },
    oauth: { clientSecret: "$!a$$b" },
  });
  expect(piLiteral("plain")).toBe("plain");
});
