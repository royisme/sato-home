// Per-server MCP key scopes (k-mcpkey-1, section 2a "The agent's MCP servers", K12): `<home>/mcp-key-scopes.json`
// maps one exact MCP server name to the shared keys (`shared-keys.json`, k-secret-2) the owner bound to that
// server. A server gets only its own bound keys; no binding means the K12 isolation as before.
// Callers: executor/pi-mcp-ext.ts (inside the pi child) and agent/mcp-brain.ts.
//
// pi-mcp-ext.ts loads this module inside the pi child, so it imports nothing that reads the gateway's config
// (config/store.ts, config/shared-keys.ts): only node built-ins and pi-env.ts, with specifiers that name the file.

import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { KEPT_ENV } from "../executor/pi-env.ts";

/** Exact server name -> the shared key names bound to it. */
export type McpKeyScopes = Record<string, readonly string[]>;

/** An MCP server name a scope may bind: no wildcard, no whitespace. */
const SERVER_NAME = /^[A-Za-z0-9._-]{1,64}$/;
/** A shared key name (the rule of config/shared-keys.ts). */
const KEY_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
/** The shortest shared value config/shared-keys.ts accepts (`SECRET_VALUE_MIN`, not imported: see the header). */
const SHARED_VALUE_MIN = 8;

/** `HOMEAGENT_HOME`, else `~/.homeagent` (the rule of config/store.ts `homeDir`). */
const defaultHome = (): string => process.env.HOMEAGENT_HOME || join(homedir(), ".homeagent");

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Undefined when `server` may hold `keys`, else one sentence naming the broken rule (names only, never values). */
export function mcpKeyScopeProblem(server: string, keys: unknown): string | undefined {
  if (server === "*" || !SERVER_NAME.test(server)) return `"${server}" is not a valid MCP server name.`;
  if (!Array.isArray(keys)) return `The keys of "${server}" are not a list.`;
  for (const key of keys) {
    if (typeof key !== "string" || key === "*" || !KEY_NAME.test(key)) return `A key of "${server}" is not a valid key name.`;
    if (KEPT_ENV.includes(key)) return `"${key}" is a host runtime variable and cannot be bound.`;
  }
  if (new Set(keys).size !== keys.length) return `The keys of "${server}" repeat a name.`;
  return undefined;
}

/** Reads the scopes. Missing gives none; anything malformed gives none and `broken: true`. Never throws. */
export function loadMcpKeyScopes(home: string = defaultHome()): { scopes: McpKeyScopes; broken: boolean } {
  let text: string;
  try {
    text = readFileSync(join(home, "mcp-key-scopes.json"), "utf8");
  } catch (error) {
    return { scopes: {}, broken: (error as NodeJS.ErrnoException).code !== "ENOENT" };
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed)) return { scopes: {}, broken: true };
    const valid = Object.entries(parsed).every(([server, keys]) => mcpKeyScopeProblem(server, keys) === undefined);
    return valid ? { scopes: parsed as McpKeyScopes, broken: false } : { scopes: {}, broken: true };
  } catch {
    return { scopes: {}, broken: true };
  }
}

/** Validates every entry, then writes atomically with mode 600 in a 700 directory. Errors name no value. */
export function saveMcpKeyScopes(scopes: McpKeyScopes, home: string = defaultHome()): void {
  for (const [server, keys] of Object.entries(scopes)) {
    const problem = mcpKeyScopeProblem(server, keys);
    if (problem !== undefined) throw new Error(problem);
  }
  mkdirSync(home, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  const file = join(home, "mcp-key-scopes.json");
  const temporary = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(scopes, null, 2)}\n`, { mode: 0o600 });
    chmodSync(temporary, 0o600);
    renameSync(temporary, file);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/** The key names bound to this exact server name; empty when none (or no scopes). */
export const allowedKeysForServer = (scopes: McpKeyScopes | undefined, serverName: string): ReadonlySet<string> =>
  new Set(scopes !== undefined && Object.hasOwn(scopes, serverName) ? scopes[serverName] : []);

/** Only the shared keys that are both present and bound. */
export const resolveScopedKeys = (sharedKeys: Readonly<Record<string, string>>, allowedKeys: ReadonlySet<string>): Record<string, string> =>
  Object.fromEntries(Object.entries(sharedKeys).filter(([name]) => allowedKeys.has(name)));

/**
 * `<home>/shared-keys.json` read by the rule of config/shared-keys.ts `loadSharedKeys`, without its imports
 * (see the header). Missing or malformed gives no key. Never throws.
 */
export function readSharedKeysRaw(home: string = defaultHome()): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(home, "shared-keys.json"), "utf8"));
    if (!isRecord(parsed)) return {};
    const valid = Object.entries(parsed).every(([name, value]) =>
      KEY_NAME.test(name) && !KEPT_ENV.includes(name) && typeof value === "string" && value.length >= SHARED_VALUE_MIN);
    return valid ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}
