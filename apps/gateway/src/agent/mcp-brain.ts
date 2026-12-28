// The brain's MCP client (k-brainmcp-1, section 2a "The agent's MCP servers"): reads `<run>/home/mcp.json`
// with `mcpLoadPlan(mcpFile(runDir), brainScope(...))` (`executor/mcp-load.ts`, `controller/brain-tools.ts`),
// checks each kept entry with pi-mcp's `validateMcpServerConfig`, connects stdio and Streamable HTTP
// servers in the background with `@earendil-works/pi-mcp`, and installs their tools as one deferred
// extension (`homeagent-mcp`). Each call passes `decide`, ends within `callTimeoutMs` (default
// `BASH_TIMEOUT_SECONDS * 1000`), honors the turn's abort signal, converts and caps output through
// pi-mcp's `toLlmContent` and `limitMcpContent`, and logs one `mcp_call` stage line with names and time only.
//
// Callers: `agent/tool-catalog.ts` (refresh on each deferred line, status line, shutdown close).
// Test seams: `home`, `env`, `fetch`, `callTimeoutMs`, `connectTimeoutMs`, `onStage`, `now`.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { defineExtension, defineTool, type Extension, type ToolRegistration } from "@earendil-works/pi-durable";
import {
  createMcpToolName, limitMcpContent, McpAbortError, McpAuthRequiredError, McpClient, McpHttpError,
  McpSessionExpiredError, McpTimeoutError, normalizeMcpInputSchema, StdioTransport, StreamableHttpTransport,
  toLlmContent, validateMcpServerConfig, type McpFetch, type McpHttpServerConfig, type McpStdioServerConfig, type Tool,
} from "@earendil-works/pi-mcp";
import { compile } from "@earendil-works/pi-schema";
import { decide } from "../claude/policy";
import { BASH_TIMEOUT_SECONDS, brainScope, type BrainToolsDeps } from "../controller/brain-tools";
import { allowedKeysForServer, loadMcpKeyScopes, readSharedKeysRaw, resolveScopedKeys, type McpKeyScopes } from "../config/mcp-key-scope";
import { mcpFile, mcpLoadPlan, type McpEntry } from "../executor/mcp-load";
import { KEPT_ENV } from "../executor/pi-env";
import type { Stage } from "../ops/log";

/** Extension name for tools from the agent's MCP servers; kept separate from `homeagent-tools` and channels. */
const MCP_EXTENSION = "homeagent-mcp";
/** Default brain MCP call bound in milliseconds (`BASH_TIMEOUT_SECONDS * 1000`). */
export const DEFAULT_CALL_TIMEOUT_MS = BASH_TIMEOUT_SECONDS * 1000;
/** Default timeout in milliseconds for server handshake and `tools/list`. */
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
/** Maximum time in milliseconds a `!command` config value may run before failing (10 s, matching pi). */
const VALUE_COMMAND_TIMEOUT_MS = BASH_TIMEOUT_SECONDS * 1000;
/** Maximum stdout bytes accepted from a `!command` config value. */
const VALUE_COMMAND_MAX_BYTES = 64 * 1024;
/** Client identity sent in the MCP `initialize` request. */
const CLIENT_INFO = { name: "homeagent", version: "1.0.0" } as const;
/** A valid variable name inside `${NAME}`; must not match digits-first, hyphens or empty strings. */
const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** The longest variable name after a bare `$`; must not match digits, `-` or empty strings. */
const VAR_NAME_PREFIX = /^[A-Za-z_][A-Za-z0-9_]*/;

export type BrainMcpDeps = {
  /** Agent run directory root; the MCP file is `<runDir>/home/mcp.json`. */
  runDir: string;
  /** Live executor config (sandbox and hard stops), read per refresh/call for `brainScope` (D3). */
  executor(): Partial<BrainToolsDeps["executor"]>;
  /** Optional home directory for `brainScope`; tests inject a public-safe/temp home, production omits it. */
  home?: string;
  /** Home of `mcp-key-scopes.json` and `shared-keys.json` (k-mcpkey-1); defaults to HOMEAGENT_HOME or `~/.homeagent`. */
  keyHome?: string;
  /** Stage logger; receives `mcp_call` and lifecycle lines with names and counts only. */
  onStage: Stage;
  /** Host environment source for `KEPT_ENV`; defaults to `process.env`. */
  env?(): Record<string, string | undefined>;
  /** Custom fetch for `StreamableHttpTransport`; tests inject a fake to avoid network calls. */
  fetch?: McpFetch;
  /** Hard upper bound in milliseconds for each tool call; defaults to `DEFAULT_CALL_TIMEOUT_MS` (10 000 ms). */
  callTimeoutMs?: number;
  /** Timeout in milliseconds for `connect` and `listTools`; defaults to `DEFAULT_CONNECT_TIMEOUT_MS`. */
  connectTimeoutMs?: number;
  /** Clock in milliseconds for call duration logging; defaults to `Date.now`. */
  now?(): number;
};

export type BrainMcp = {
  /** Re-reads `<runDir>/home/mcp.json`, starts new/changed entries, closes removed ones, and reconnects closed kept servers. */
  refresh(): void;
  /** One line naming file errors or enabled servers that currently have no tools in the catalog, with reason; undefined when none. */
  statusLine(): string | undefined;
  /** Closes every connected or connecting server and removes their tools. */
  close(): Promise<void>;
  /** Resolves once all currently in-flight background connections settle (used by tests; turns never wait). */
  whenSettled(): Promise<void>;
};

type ValidatedEntry =
  | { kind: "stdio"; config: McpStdioServerConfig & Record<string, unknown> }
  | { kind: "http"; config: McpHttpServerConfig & Record<string, unknown> };

type ServerSlot =
  | { kind: "connecting"; generation: number; entryHash: string; client?: McpClient; abort: AbortController }
  | { kind: "connected"; generation: number; entryHash: string; client: McpClient; tools: Tool[]; timeoutMs: number }
  | { kind: "disconnected"; generation: number; entryHash: string; reason: string }
  | { kind: "refused"; entryHash: string; reason: string }
  | { kind: "needs_sign_in"; entryHash: string }
  | { kind: "error"; entryHash: string; reason: string };

type CallStatus = "ok" | "error" | "timeout" | "aborted" | "refused" | "disconnected";

const textErr = (text: string) => ({ isError: true as const, output: [{ type: "text" as const, text }] });

const slotNote = (name: string, slot: ServerSlot): string | undefined => {
  if (slot.kind === "connecting") return `${name} (connecting)`;
  if (slot.kind === "refused") return `${name} (refused: ${slot.reason})`;
  if (slot.kind === "needs_sign_in") return `${name} (needs sign-in)`;
  if (slot.kind === "error" || slot.kind === "disconnected") return `${name} (${slot.reason})`;
  return slot.tools.length === 0 ? `${name} (no tools)` : undefined;
};
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const firstLine = (text: string): string => text.split(/\r?\n/, 1)[0]?.trim() || text.trim();

// pi-mcp includes the body in generic HTTP error messages, where a server can echo a header value (k-brainmcp-1b).
function serverErrorText(error: unknown): string {
  return error instanceof McpHttpError && error.body !== ""
    && !(error instanceof McpAuthRequiredError) && !(error instanceof McpSessionExpiredError)
    ? `MCP HTTP request failed with status ${error.status}`
    : firstLine(errorMessage(error));
}

/** Keeps only the `KEPT_ENV` variables that are present in `source`. */
const keptEnvOf = (source: Record<string, string | undefined>): Record<string, string> =>
  Object.fromEntries(KEPT_ENV.flatMap((name) => (source[name] === undefined ? [] : [[name, source[name]]])));

/** Expands `${NAME}`, `$NAME`, `$$` and `$!` using only `kept`, matching pi's grammar (`executor/mcp-load.ts`). */
function expandTemplate(value: string, kept: Record<string, string>): string {
  let out = "";
  let index = 0;
  while (index < value.length) {
    const dollar = value.indexOf("$", index);
    if (dollar < 0) return out + value.slice(index);
    out += value.slice(index, dollar);
    const next = value[dollar + 1];
    if (next === "$" || next === "!") {
      out += next;
      index = dollar + 2;
      continue;
    }
    if (next === "{") {
      const end = value.indexOf("}", dollar + 2);
      if (end < 0) {
        out += "$";
        index = dollar + 1;
        continue;
      }
      const name = value.slice(dollar + 2, end);
      out += VAR_NAME.test(name) ? (kept[name] ?? "") : value.slice(dollar, end + 1);
      index = end + 1;
      continue;
    }
    const match = value.slice(dollar + 1).match(VAR_NAME_PREFIX);
    if (match !== null) {
      out += kept[match[0]] ?? "";
      index = dollar + 1 + match[0].length;
      continue;
    }
    out += "$";
    index = dollar + 1;
  }
  return out;
}

/**
 * Runs a `!command` config value asynchronously with `KEPT_ENV` only; stdout goes into the value and
 * nowhere else. Failures report only exit code or timeout, never stdout or stderr, so tokens never leak.
 */
function runValueCommand(command: string, kept: Record<string, string>, cwd: string, signal: AbortSignal): Promise<string> {
  return new Promise((resolveValue, rejectValue) => {
    execFile(
      "/bin/sh", ["-c", command],
      { cwd, env: kept, timeout: VALUE_COMMAND_TIMEOUT_MS, maxBuffer: VALUE_COMMAND_MAX_BYTES, signal },
      (error, stdout) => {
        if (error === null) return resolveValue(stdout.replace(/[\r\n]+$/, ""));
        if (signal.aborted) return rejectValue(new Error("value command aborted"));
        const execError = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
        if (execError.killed === true) return rejectValue(new Error("value command timed out"));
        const detail = typeof execError.code === "number" ? `exit ${execError.code}` : (execError.signal ?? "failed");
        rejectValue(new Error(`value command failed (${detail})`));
      },
    );
  });
}

/** Resolves one `env` or `headers` map: `!command` runs with `kept` only, `${VAR}` reads `vars` (kept plus this server's bound keys). */
async function resolveStringMap(
  record: Record<string, string> | undefined,
  kept: Record<string, string>,
  vars: Record<string, string>,
  cwd: string,
  signal: AbortSignal,
): Promise<Record<string, string>> {
  if (record === undefined) return {};
  const resolved: Record<string, string> = {};
  for (const [key, raw] of Object.entries(record)) {
    resolved[key] = raw.startsWith("!")
      ? await runValueCommand(raw.slice(1), kept, cwd, signal)
      : expandTemplate(raw, vars);
  }
  return resolved;
}

/** Normalizes an MCP tool's JSON Schema and falls back to an empty object schema if pi-schema cannot compile it (D11). */
function safeParameters(inputSchema: Record<string, unknown>): Record<string, unknown> {
  const normalized = normalizeMcpInputSchema(inputSchema);
  try {
    compile(normalized);
    return normalized;
  } catch {
    return { type: "object", properties: {} };
  }
}

/** Formats an MCP tool description with the brain's call bound sentence from `BASH_TIMEOUT_SECONDS`. */
const toolDescription = (description: string | undefined): string => {
  const bound = `The call ends within ${BASH_TIMEOUT_SECONDS} s; longer work is a task.`;
  const trimmed = description?.trim() ?? "";
  return trimmed === "" ? bound : `${trimmed} ${bound}`;
};

export function createBrainMcp(deps: BrainMcpDeps, install: (extension: Extension) => void): BrainMcp {
  const path = mcpFile(deps.runDir);
  const callTimeoutCapMs = deps.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
  const connectTimeoutMs = deps.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const now = deps.now ?? (() => Date.now());
  const slots = new Map<string, ServerSlot>();
  const pendingConnects = new Set<Promise<void>>();
  let fileError: string | undefined;
  let lastInstalledKey: string | undefined;
  let nextGeneration = 0;
  let closed = false;
  let scopes: McpKeyScopes = {};

  const currentScope = () =>
    brainScope({
      root: deps.runDir,
      executor: deps.executor(),
      ...(deps.home === undefined ? {} : { home: deps.home }),
    });

  const closeClientSafely = (server: string, client: McpClient | undefined): Promise<void> =>
    client === undefined
      ? Promise.resolve()
      : client.close().catch((error) => {
          deps.onStage("mcp_close_error", { server, error: serverErrorText(error) });
        });

  const stopSlot = (name: string, slot: ServerSlot): Promise<void> => {
    if (slot.kind === "connecting") {
      slot.abort.abort();
      return closeClientSafely(name, slot.client);
    }
    return slot.kind === "connected" ? closeClientSafely(name, slot.client) : Promise.resolve();
  };

  // Leave reconnection to the next refresh so it gets fresh headers and a fresh transport (k-brainmcp-1b).
  const disconnectAfterCall = (server: string, generation: number, reason: string): void => {
    const current = slots.get(server);
    if (current?.kind !== "connected" || current.generation !== generation) return;
    slots.set(server, { kind: "disconnected", generation, entryHash: current.entryHash, reason });
    void closeClientSafely(server, current.client);
    reinstall();
  };

  const buildTool = (serverName: string, toolName: string, mcpTool: Tool, generation: number): ToolRegistration =>
    defineTool({
      name: toolName,
      description: toolDescription(mcpTool.description),
      parameters: safeParameters(mcpTool.inputSchema),
      replay: "unsafe",
      deferred: true,
      execute: async (input, _api, context) => {
        const startedAt = now();
        const logCall = (status: CallStatus) =>
          deps.onStage("mcp_call", { server: serverName, tool: mcpTool.name, status, ms: Math.max(0, Math.round(now() - startedAt)) });
        const verdict = decide(toolName, input, currentScope());
        if (verdict.decision !== "allow") {
          logCall("refused");
          const suffix = verdict.decision === "ask" ? ". A turn cannot ask the owner; a task can (start_task)." : "";
          return textErr(`${verdict.reason}${suffix}`);
        }
        const slot = slots.get(serverName);
        if (slot === undefined || slot.kind !== "connected" || slot.generation !== generation) {
          logCall("disconnected");
          return textErr(`MCP server "${serverName}" is not connected.`);
        }
        try {
          const result = await slot.client.callTool(mcpTool.name, isRecord(input) ? input : {}, {
            timeoutMs: slot.timeoutMs,
            ...(context.abortSignal === undefined ? {} : { signal: context.abortSignal }),
          });
          const { content } = await limitMcpContent(toLlmContent(result));
          const output = content.map((block) => ({
            type: "text" as const,
            text: block.type === "text" ? block.text : `[${block.type} (${block.mimeType})]`,
          }));
          logCall(result.isError === true ? "error" : "ok");
          return { ...(result.isError === true ? { isError: true } : {}), output: output.length === 0 ? [{ type: "text", text: "(no output)" }] : output };
        } catch (error) {
          if (error instanceof McpAuthRequiredError || error instanceof McpSessionExpiredError) {
            const reason = error instanceof McpAuthRequiredError ? "needs sign-in" : "session expired";
            logCall("error");
            disconnectAfterCall(serverName, generation, reason);
            return textErr(`MCP tool ${toolName} failed: ${reason}.`);
          }
          if (error instanceof McpTimeoutError) {
            logCall("timeout");
            return textErr(`MCP tool ${toolName} timed out after ${slot.timeoutMs / 1000} s.`);
          }
          if (error instanceof McpAbortError || context.abortSignal?.aborted === true) {
            logCall("aborted");
            return textErr(`MCP tool ${toolName} was cancelled.`);
          }
          logCall("error");
          return textErr(serverErrorText(error));
        }
      },
    });

  const reinstall = (): void => {
    const taken = new Set<string>();
    const tools: ToolRegistration[] = [];
    const keyParts: string[] = [];
    for (const [serverName, slot] of slots.entries()) {
      if (slot.kind !== "connected") continue;
      for (const mcpTool of slot.tools) {
        const toolName = createMcpToolName(serverName, mcpTool.name, (candidate) => taken.has(candidate));
        taken.add(toolName);
        tools.push(buildTool(serverName, toolName, mcpTool, slot.generation));
        keyParts.push(`${slot.generation}:${toolName}:${mcpTool.description ?? ""}:${JSON.stringify(mcpTool.inputSchema)}`);
      }
    }
    const key = keyParts.join("\n");
    if (key === lastInstalledKey) return;
    lastInstalledKey = key;
    install(defineExtension({ name: MCP_EXTENSION, tools }));
  };

  const isCurrent = (name: string, generation: number): boolean => {
    if (closed) return false;
    const slot = slots.get(name);
    return slot !== undefined && "generation" in slot && slot.generation === generation;
  };

  const connectInBackground = async (name: string, validated: ValidatedEntry, entryHash: string, generation: number, abort: AbortController): Promise<void> => {
    let client: McpClient | undefined;
    try {
      const kept = keptEnvOf(deps.env?.() ?? process.env);
      const vars = { ...kept, ...resolveScopedKeys(readSharedKeysRaw(deps.keyHome), allowedKeysForServer(scopes, name)) };
      const transport = validated.kind === "stdio"
        ? new StdioTransport({
            command: validated.config.command,
            ...(validated.config.args === undefined ? {} : { args: validated.config.args }),
            cwd: validated.config.cwd === undefined ? deps.runDir : resolve(deps.runDir, validated.config.cwd),
            env: { ...vars, ...(await resolveStringMap(validated.config.env, kept, vars, deps.runDir, abort.signal)) },
            inheritEnv: false,
          })
        : new StreamableHttpTransport({
            url: validated.config.url,
            headers: await resolveStringMap(validated.config.headers, kept, vars, deps.runDir, abort.signal),
            ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
          });
      if (!isCurrent(name, generation)) return;
      client = new McpClient({ ...CLIENT_INFO, requestTimeoutMs: connectTimeoutMs });
      const activeSlot = slots.get(name);
      if (activeSlot?.kind === "connecting" && activeSlot.generation === generation) activeSlot.client = client;
      client.onError((error) => {
        if (isCurrent(name, generation)) deps.onStage("mcp_transport_error", { server: name, error: serverErrorText(error) });
      });
      client.onClose(() => {
        if (closed) return;
        const current = slots.get(name);
        if (current?.kind !== "connected" || current.generation !== generation) return;
        slots.set(name, { kind: "disconnected", generation, entryHash, reason: "server exited" });
        deps.onStage("mcp_disconnected", { server: name });
        reinstall();
      });
      await client.connect(transport);
      if (!isCurrent(name, generation)) return void (await closeClientSafely(name, client));
      let tools: Tool[];
      try {
        tools = await client.listTools({ signal: abort.signal, timeoutMs: connectTimeoutMs });
      } catch (error) {
        if (client.serverCapabilities?.tools !== undefined) throw error;
        tools = [];
      }
      if (!isCurrent(name, generation)) return void (await closeClientSafely(name, client));
      const configuredMs = validated.config.timeout === undefined ? callTimeoutCapMs : Math.round(validated.config.timeout * 1000);
      slots.set(name, { kind: "connected", generation, entryHash, client, tools, timeoutMs: Math.min(configuredMs, callTimeoutCapMs) });
      deps.onStage("mcp_connected", { server: name, tools: tools.length });
      reinstall();
    } catch (error) {
      await closeClientSafely(name, client);
      if (!isCurrent(name, generation)) return;
      if (error instanceof McpAuthRequiredError) {
        slots.set(name, { kind: "needs_sign_in", entryHash });
        deps.onStage("mcp_auth_required", { server: name });
      } else {
        const reason = serverErrorText(error);
        slots.set(name, { kind: "error", entryHash, reason });
        deps.onStage("mcp_connect_failed", { server: name, error: reason });
      }
      reinstall();
    }
  };

  const startEntry = (name: string, entry: McpEntry, entryHash: string): void => {
    const validated = validateMcpServerConfig(name, entry);
    if (validated.kind === "invalid") return void slots.set(name, { kind: "refused", entryHash, reason: validated.error });
    if (validated.kind === "http" && validated.config.oauth !== undefined) return void slots.set(name, { kind: "needs_sign_in", entryHash });
    const generation = ++nextGeneration;
    const abort = new AbortController();
    slots.set(name, { kind: "connecting", generation, entryHash, abort });
    const job = connectInBackground(name, validated, entryHash, generation, abort).finally(() => pendingConnects.delete(job));
    pendingConnects.add(job);
  };

  const clearAllSlots = (): void => {
    for (const [name, slot] of slots.entries()) void stopSlot(name, slot);
    slots.clear();
    reinstall();
  };

  return {
    refresh() {
      if (closed) return;
      scopes = loadMcpKeyScopes(deps.keyHome).scopes;
      const plan = mcpLoadPlan(path, currentScope(), { scopes });
      if (plan.missing === true || plan.error !== undefined) {
        fileError = plan.error;
        clearAllSlots();
        return;
      }
      fileError = undefined;
      const activeNames = new Set<string>([
        ...plan.servers.map((server) => server.name),
        ...plan.refused.map((server) => server.name),
      ]);
      // Close servers removed from the file or marked `enabled: false`.
      for (const [name, slot] of [...slots.entries()]) {
        if (!activeNames.has(name)) {
          slots.delete(name);
          void stopSlot(name, slot);
        }
      }
      for (const { name, reason } of plan.refused) {
        const existing = slots.get(name);
        const entryHash = sha256(`refused:${reason}`);
        if (existing?.kind === "refused" && existing.entryHash === entryHash) continue;
        if (existing !== undefined) void stopSlot(name, existing);
        slots.set(name, { kind: "refused", entryHash, reason });
      }
      // Compare each kept entry against the entry its server was started from.
      for (const { name, entry } of plan.servers) {
        const entryHash = sha256(JSON.stringify([entry, scopes[name] ?? []]));
        const existing = slots.get(name);
        if (existing === undefined || existing.entryHash !== entryHash) {
          if (existing !== undefined) void stopSlot(name, existing);
          startEntry(name, entry, entryHash);
          continue;
        }
        // Independently of entry changes, reconnect any kept server whose connection closed.
        if (existing.kind === "disconnected") {
          startEntry(name, entry, entryHash);
        }
      }
      reinstall();
    },

    statusLine() {
      if (fileError !== undefined) return `MCP servers: ${firstLine(fileError)}.`;
      const parts = [...slots.entries()].flatMap(([name, slot]) => {
        const note = slotNote(name, slot);
        return note === undefined ? [] : [note];
      });
      return parts.length === 0 ? undefined : `MCP servers with no tools: ${parts.join("; ")}.`;
    },

    async close() {
      if (closed) return;
      closed = true;
      const stops = [...slots.entries()].map(([name, slot]) => stopSlot(name, slot));
      slots.clear();
      await Promise.allSettled([...stops, ...pendingConnects]);
    },

    async whenSettled() {
      while (pendingConnects.size > 0) await Promise.allSettled([...pendingConnects]);
    },
  };
}
