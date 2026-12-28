// The agent's MCP servers (k-ext-1, section 2a "The agent's MCP servers"): where the one file is, how
// it is read, and the one load guard that decides which servers may start. Callers:
// executor/pi-session.ts (the plan behind the flags and the brief), executor/pi-mcp-ext.ts (inside the
// pi child: the servers it registers) and the brain's MCP client (k-brainmcp-1). Pure but for the
// file read; tests pass a temporary file and a scope.
//
// pi-mcp-ext.ts loads this module inside the pi child, so it imports nothing that reads the gateway's
// config at import (agent/layout.ts does, through its imports): the specifiers name the file, as
// pi's extension loader wants.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { decide, type Scope } from "../claude/policy.ts";
import { allowedKeysForServer, loadMcpKeyScopes, readSharedKeysRaw, resolveScopedKeys, type McpKeyScopes } from "../config/mcp-key-scope.ts";
import { KEPT_ENV } from "./pi-env.ts";

/** One `mcpServers` entry as the file holds it; pi validates its fields when it is registered. */
export type McpEntry = Record<string, unknown>;

export type McpGuard = { ok: true } | { ok: false; reason: string };

/** What a task loads: the servers the guard kept, the ones it refused, and why the file gave none. */
export type McpLoadPlan = {
  servers: { name: string; entry: McpEntry }[];
  refused: { name: string; reason: string }[];
  /** The file could not be read or parsed: no server at all. */
  error?: string;
  /** The file does not exist; the brief says so. */
  missing?: true;
};

/**
 * `<run>/home/mcp.json`: the one file both minds read (2a). The home is `homeDirOf(runDir)`
 * (agent/layout.ts); that module is not imported here (see the header), and a test holds the two equal.
 */
export const mcpFile = (runDir: string): string => join(runDir, "home", "mcp.json");

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The file's `mcpServers` object; undefined when the file is absent; an error string naming the file
 * when it cannot be read, does not parse, or holds no `mcpServers` object. Never throws: it runs
 * inside a task's start.
 */
export const readMcpFile = (path: string): Record<string, unknown> | string | undefined => {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return `${path}: ${error instanceof Error ? error.message : String(error)}`;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return `${path}: ${error instanceof Error ? error.message : String(error)}`;
  }
  const servers = isRecord(parsed) ? parsed.mcpServers : undefined;
  return isRecord(servers) ? servers : `${path}: "mcpServers" is not an object`;
};

/** A variable name as pi's template reader takes it (pi `dist/core/resolve-config-value.js:9-10`). */
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** The longest name after a bare `$`; must not match a `$` followed by a digit, `-` or nothing. */
const NAME_PREFIX = /^[A-Za-z_][A-Za-z0-9_]*/;

/**
 * The environment variables a string value names, by pi's own grammar
 * (`dist/core/resolve-config-value.js:21-64`): `${NAME}` and a bare `$NAME`; `$$` and `$!` are
 * literal escapes, a `${...}` that holds no name is literal, and so is a `$` with no name after it.
 * An unclosed `${` gives a literal `$` and the scan goes on at the next character (`:37-43`), so a
 * later `$NAME` in the same value is still a reference.
 */
export const envReferences = (value: string): string[] => {
  const names: string[] = [];
  let index = 0;
  while (index < value.length) {
    const dollar = value.indexOf("$", index);
    if (dollar < 0) break;
    const next = value[dollar + 1];
    if (next === "$" || next === "!") {
      index = dollar + 2;
      continue;
    }
    if (next === "{") {
      const end = value.indexOf("}", dollar + 2);
      if (end < 0) {
        index = dollar + 1;
        continue;
      }
      const name = value.slice(dollar + 2, end);
      if (NAME.test(name)) names.push(name);
      index = end + 1;
      continue;
    }
    const match = value.slice(dollar + 1).match(NAME_PREFIX);
    if (match !== null) names.push(match[0]);
    index = dollar + 1 + (match?.[0].length ?? 0);
  }
  return names;
};

/** The fields whose string values pi resolves (`${NAME}`, `$NAME`, whole-value `!command`) before a server starts. */
const RESOLVED_FIELDS = ["env", "headers", "oauth"] as const;

/** Each string value of `env`, `headers` and `oauth`, with the field it came from. */
const resolvedValues = (entry: McpEntry): { field: string; value: string }[] =>
  RESOLVED_FIELDS.flatMap((field) => {
    const values = entry[field];
    if (!isRecord(values)) return [];
    return Object.entries(values).flatMap(([key, value]) =>
      typeof value === "string" ? [{ field: `${field}.${key}`, value }] : []);
  });

/**
 * The one load guard (2a): the first reason a server may not start, or ok. A launch line passes the gate
 * the executor's own `bash` passes; each `!command` value passes it with `valueCommand`, because its output
 * goes into the server's value and nowhere else, so printing a cloud token there is not the agent reading it
 * (d-gcloudask-1). An `ask` refuses either way, because no card is raised at load. A variable reference
 * outside the kept environment and an `auth` field are refused, because either would hand a provider key to
 * the server; a reference to a shared key the owner bound to this server (`allowedKeys`, k-mcpkey-1) passes.
 */
export const guardServer = (
  _name: string,
  entry: McpEntry,
  scope: Scope,
  options?: { allowedKeys?: ReadonlySet<string> },
): McpGuard => {
  const { command, url } = entry;
  if (typeof command !== "string" && typeof url !== "string") {
    return { ok: false, reason: "command: it has neither a string command nor a string url" };
  }
  if (typeof command === "string") {
    const args = Array.isArray(entry.args) ? entry.args.map(String) : [];
    const verdict = decide("Bash", { command: [command, ...args].join(" ") }, scope);
    if (verdict.decision !== "allow") return { ok: false, reason: `command: ${verdict.reason}` };
  }
  const values = resolvedValues(entry);
  for (const { field, value } of values.filter((item) => item.value.startsWith("!"))) {
    const verdict = decide("Bash", { command: value.slice(1) }, { ...scope, valueCommand: true });
    if (verdict.decision !== "allow") return { ok: false, reason: `${field}: ${verdict.reason}` };
  }
  for (const { field, value } of values.filter((item) => !item.value.startsWith("!"))) {
    const outside = envReferences(value).find((name) => !KEPT_ENV.includes(name) && options?.allowedKeys?.has(name) !== true);
    if (outside === undefined) continue;
    const bound = (options?.allowedKeys?.size ?? 0) === 0 ? "" : " or bound to this server";
    return { ok: false, reason: `${field}: $${outside} is not in the kept environment${bound}` };
  }
  if ("auth" in entry) return { ok: false, reason: "auth: auth sends a provider key" };
  return { ok: true };
};

/**
 * The servers a task loads from the file: each enabled entry judged by `guardServer` with the keys
 * `scopes` binds to its exact name (k-mcpkey-1); `enabled: false` is in neither list.
 */
export const mcpLoadPlan = (path: string, scope: Scope, options?: { scopes?: McpKeyScopes }): McpLoadPlan => {
  const file = readMcpFile(path);
  if (file === undefined) return { servers: [], refused: [], missing: true };
  if (typeof file === "string") return { servers: [], refused: [], error: file };
  const plan: McpLoadPlan = { servers: [], refused: [] };
  for (const [name, value] of Object.entries(file)) {
    const entry = isRecord(value) ? value : {};
    if (entry.enabled === false) continue;
    const guard = guardServer(name, entry, scope, options?.scopes === undefined ? undefined : { allowedKeys: allowedKeysForServer(options.scopes, name) });
    if (guard.ok) plan.servers.push({ name, entry });
    else plan.refused.push({ name, reason: guard.reason });
  }
  return plan;
};

/**
 * A stdio server's `env` (2a: a server must not inherit the keys): an empty value for every variable
 * of the inherited environment outside `KEPT_ENV` that the entry does not set, then the shared keys
 * bound to this server (`scopedKeys`, k-mcpkey-1), then the entry's own values. pi spreads this over its
 * own environment, so a name stays with an empty value; no other value reaches the server (P4).
 */
export const blankedEnv = (
  own: unknown,
  inherited: Record<string, string | undefined>,
  scopedKeys: Readonly<Record<string, string>> = {},
): Record<string, unknown> => {
  const entryEnv = isRecord(own) ? own : {};
  const blanks = Object.keys(inherited)
    .filter((name) => !KEPT_ENV.includes(name) && !(name in entryEnv) && !(name in scopedKeys))
    .map((name) => [name, ""]);
  return { ...Object.fromEntries(blanks), ...scopedKeys, ...entryEnv };
};

/**
 * A value pi reads back as exactly `value`: each `$` and `!` is escaped (`$$`, `$!`), so a key value
 * never names a variable and never starts a `!command` (pi `dist/core/resolve-config-value.js`).
 */
export const piLiteral = (value: string): string => value.replace(/[$!]/g, (char) => `$${char}`);

/** `value` with each reference to a name in `scopedKeys` replaced by that key as a pi literal; the rest unchanged. */
const substituteScoped = (value: string, scopedKeys: Readonly<Record<string, string>>): string => {
  const bound = (name: string) => Object.hasOwn(scopedKeys, name);
  let out = "";
  let index = 0;
  while (index < value.length) {
    const dollar = value.indexOf("$", index);
    if (dollar < 0) return out + value.slice(index);
    out += value.slice(index, dollar);
    const next = value[dollar + 1];
    const end = next === "{" ? value.indexOf("}", dollar + 2) : -1;
    const braced = end < 0 ? undefined : value.slice(dollar + 2, end);
    const bare = next === "{" ? undefined : value.slice(dollar + 1).match(NAME_PREFIX)?.[0];
    let length = next === "$" || next === "!" ? 2 : 1;
    if (braced !== undefined) length = braced.length + 3;
    else if (bare !== undefined) length = bare.length + 1;
    const name = braced !== undefined && NAME.test(braced) ? braced : bare;
    out += name !== undefined && bound(name) ? piLiteral(scopedKeys[name]!) : value.slice(dollar, dollar + length);
    index = dollar + length;
  }
  return out;
};

/**
 * The entry with every non-`!command` string of `env`, `headers` and `oauth` given this server's bound keys
 * (k-mcpkey-1): pi resolves references from its own environment, which holds no shared key, so they are put in
 * as literals here. A reference to a kept name is left for pi.
 */
export const resolveScopedEntry = (entry: McpEntry, scopedKeys: Readonly<Record<string, string>>): McpEntry => {
  const resolved: McpEntry = { ...entry };
  for (const field of RESOLVED_FIELDS) {
    const values = entry[field];
    if (!isRecord(values)) continue;
    resolved[field] = Object.fromEntries(Object.entries(values).map(([key, value]) =>
      [key, typeof value === "string" && !value.startsWith("!") ? substituteScoped(value, scopedKeys) : value]));
  }
  return resolved;
};

/** Registers every guarded server from `env.HOMEAGENT_MCP_FILE` with only its own bound shared keys (k-mcpkey-1). */
export function registerScopedMcpServers(
  pi: { registerMcpServer(name: string, config: Record<string, unknown>): void },
  taskScope: Scope,
  env: Record<string, string | undefined> = process.env,
): void {
  const file = env.HOMEAGENT_MCP_FILE;
  if (file === undefined) return;
  const keyHome = env.HOMEAGENT_KEYS_HOME || join(homedir(), ".homeagent");
  const { scopes } = loadMcpKeyScopes(keyHome);
  const shared = Object.keys(scopes).length === 0 ? {} : readSharedKeysRaw(keyHome);
  for (const { name, entry: raw } of mcpLoadPlan(file, taskScope, { scopes }).servers) {
    const scoped = resolveScopedKeys(shared, allowedKeysForServer(scopes, name));
    const entry = resolveScopedEntry(raw, scoped);
    const literal = Object.fromEntries(Object.entries(scoped).map(([key, value]) => [key, piLiteral(value)]));
    try {
      pi.registerMcpServer(name, typeof entry.command === "string" ? { ...entry, env: blankedEnv(entry.env, env, literal) } : entry);
    } catch {
      // pi's own validation refused the entry: the task goes on without that server's tools.
    }
  }
}
