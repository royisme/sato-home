// Purpose: proves the brain's MCP client (k-brainmcp-1) reads `<run>/home/mcp.json` via
// `mcpLoadPlan` and `brainScope`, validates kept entries with pi-mcp, isolates stdio env to
// KEPT_ENV + entry env with async `!command`, enforces the injectable call timeout (default 10 000 ms)
// and turn abort, reports parse/file/refused/auth/connect errors in the deferred line even with no
// other deferred tool, reloads changes, reconnects after exit, auth failure or session expiry,
// keeps failed connects without retrying until changed, keeps HTTP error bodies out of tool results
// and logs, and closes all servers on stop.

import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { createRegistry, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { MCP_OUTPUT_MAX_BYTES, type McpFetch } from "@earendil-works/pi-mcp";
import { BASH_TIMEOUT_SECONDS, brainScope } from "../controller/brain-tools";
import { guardServer } from "../executor/mcp-load";
import { KEPT_ENV } from "../executor/pi-env";
import { createBrainMcp, DEFAULT_CALL_TIMEOUT_MS, type BrainMcp } from "./mcp-brain";
import { startToolCatalog } from "./tool-catalog";

const FAKE_SERVER = resolve(import.meta.dir, "../../test/fixtures/fake-mcp-server.ts");
const BUN_BIN = process.execPath;

const dirs: string[] = [];
const activeMcps: { close(): Promise<void> }[] = [];

afterEach(async () => {
  for (const mcp of activeMcps.splice(0)) await mcp.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const makeRunDir = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "mcp-brain-")));
  dirs.push(dir);
  mkdirSync(join(dir, "home"), { recursive: true });
  mkdirSync(join(dir, "features"), { recursive: true });
  return dir;
};

const writeMcpJson = (runDir: string, content: unknown) => {
  writeFileSync(join(runDir, "home", "mcp.json"), typeof content === "string" ? content : JSON.stringify(content, null, 2));
};

const waitFor = async (predicate: () => boolean, timeoutMs = 4000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await Bun.sleep(20);
  }
  throw new Error("Timed out waiting for condition");
};

const fakeApi = {} as ToolExecutionApi;
const openExecutor = () => ({ hardStops: [] });

test("stdio server tools are registered deferred with pi-mcp names, normalized schemas, 10 s description, capped output and safe stage logs", async () => {
  const runDir = makeRunDir();
  writeMcpJson(runDir, {
    mcpServers: {
      demo: {
        command: BUN_BIN,
        args: ["run", FAKE_SERVER, "--tools", "echo,big,image"],
      },
    },
  });

  const registry = createRegistry();
  const stages: { stage: string; fields: Record<string, unknown> }[] = [];
  // Uses default callTimeoutMs, env, home and now seams (T13).
  const mcp: BrainMcp = createBrainMcp(
    {
      runDir,
      executor: openExecutor,
      onStage: (stage, fields = {}) => stages.push({ stage, fields }),
    },
    (ext) => registry.install(ext),
  );
  activeMcps.push(mcp);

  mcp.refresh();
  // A turn never waits for connect: statusLine reports connecting immediately.
  expect(mcp.statusLine()).toBe("MCP servers with no tools: demo (connecting).");
  await mcp.whenSettled();
  expect(mcp.statusLine()).toBeUndefined();

  const tools = registry.snapshot().tools().map((entry) => entry.tool);
  const echo = tools.find((tool) => tool.name === "mcp__demo__echo");
  const big = tools.find((tool) => tool.name === "mcp__demo__big");
  const image = tools.find((tool) => tool.name === "mcp__demo__image");
  expect(echo).toBeDefined();
  expect(echo!.deferred).toBe(true);
  expect(echo!.description).toContain("Echoes the provided text back.");
  expect(echo!.description).toContain(`The call ends within ${BASH_TIMEOUT_SECONDS} s; longer work is a task.`);
  // normalizeMcpInputSchema adds `type: "object"` when omitted by the server.
  expect((echo!.parameters as Record<string, unknown>).type).toBe("object");

  const secretPayload = "SENSITIVE_INPUT_PAYLOAD_12345";
  const echoResult = await echo!.execute({ text: secretPayload }, fakeApi, BACKGROUND_CONTEXT);
  expect(echoResult.isError).toBeUndefined();
  expect(echoResult.output).toEqual([{ type: "text", text: `echo:${secretPayload}` }]);

  const bigResult = await big!.execute({}, fakeApi, BACKGROUND_CONTEXT);
  expect(bigResult.isError).toBeUndefined();
  const bigText = bigResult.output?.[0]?.type === "text" ? bigResult.output[0].text : "";
  expect(bigText).toContain("truncated");
  expect(Buffer.byteLength(bigText, "utf8")).toBeLessThan(MCP_OUTPUT_MAX_BYTES + 1024);

  const imgResult = await image!.execute({}, fakeApi, BACKGROUND_CONTEXT);
  expect(imgResult.isError).toBeUndefined();
  expect(imgResult.output).toEqual([
    { type: "text", text: "caption" },
    { type: "text", text: "[image (image/png)]" },
  ]);

  // Every call writes one `mcp_call` stage line with server, tool, status and ms, never input or output.
  const callLines = stages.filter((line) => line.stage === "mcp_call");
  expect(callLines.length).toBe(3);
  expect(callLines[0]!.fields).toMatchObject({ server: "demo", tool: "echo", status: "ok" });
  expect(typeof callLines[0]!.fields.ms).toBe("number");
  expect(JSON.stringify(stages)).not.toContain(secretPayload);
  expect(JSON.stringify(stages)).not.toContain("iVBORw0KGgo");
});

test("a call longer than the bound ends with a time-out, the default bound is 10 000 ms, and a cut turn cancels in-flight calls", async () => {
  expect(DEFAULT_CALL_TIMEOUT_MS).toBe(10_000);
  expect(BASH_TIMEOUT_SECONDS * 1000).toBe(10_000);

  const runDir = makeRunDir();
  writeMcpJson(runDir, {
    mcpServers: {
      timer: {
        command: BUN_BIN,
        args: ["run", FAKE_SERVER, "--tools", "slow"],
        // Server asks for 60 s, but the client caps calls at callTimeoutMs (default 10 000 ms).
        timeout: 60,
      },
    },
  });

  const registry = createRegistry();
  const stages: { stage: string; fields: Record<string, unknown> }[] = [];
  const mcp = createBrainMcp(
    {
      runDir,
      executor: openExecutor,
      home: "/Users/alice",
      callTimeoutMs: 200,
      onStage: (stage, fields = {}) => stages.push({ stage, fields }),
    },
    (ext) => registry.install(ext),
  );
  activeMcps.push(mcp);
  mcp.refresh();
  await mcp.whenSettled();

  const slow = registry.snapshot().tools().find((entry) => entry.tool.name === "mcp__timer__slow")!.tool;

  const abort = new AbortController();
  setTimeout(() => abort.abort("turn cut"), 50);
  const abortedResult = await slow.execute({ ms: 2000 }, fakeApi, withAbortSignal(abort.signal, BACKGROUND_CONTEXT));
  expect(abortedResult.isError).toBe(true);
  expect(abortedResult.output?.[0]?.type === "text" && abortedResult.output[0].text).toContain("cancelled");
  expect(stages.at(-1)?.fields).toMatchObject({ server: "timer", tool: "slow", status: "aborted" });

  const started = Date.now();
  const timeoutResult = await slow.execute({ ms: 2000 }, fakeApi, BACKGROUND_CONTEXT);
  const elapsed = Date.now() - started;
  expect(timeoutResult.isError).toBe(true);
  expect(timeoutResult.output?.[0]?.type === "text" && timeoutResult.output[0].text).toContain("timed out");
  expect(elapsed).toBeGreaterThanOrEqual(150);
  expect(elapsed).toBeLessThan(1500);
  expect(stages.at(-1)?.fields).toMatchObject({ server: "timer", tool: "slow", status: "timeout" });
});

test("brainScope with sandbox unset keeps npx -y entries; refused servers are never started and appear in the deferred line", async () => {
  const runDir = makeRunDir();
  const scope = brainScope({ root: runDir, home: "/Users/alice", executor: { hardStops: [] } });
  expect(guardServer("pkg", { command: "npx", args: ["-y", "@example/mcp-server"] }, scope)).toEqual({ ok: true });

  const marker = join(runDir, "should-not-start");
  writeMcpJson(runDir, {
    mcpServers: {
      sudo_bad: { command: "sudo", args: [BUN_BIN, "run", FAKE_SERVER, "--started", marker] },
      gh_bad: { command: "gh", args: ["mcp"] },
      key_ref: { command: BUN_BIN, args: ["run", FAKE_SERVER, "--started", marker], env: { K: "${OPENAI_API_KEY}" } },
      auth_bad: { url: "https://example.com/mcp", auth: { provider: "openai" } },
      sse_bad: { type: "sse", url: "https://example.com/sse" },
      disabled_srv: { command: "sudo", args: ["true"], enabled: false },
    },
  });

  const registry = createRegistry();
  const mcp = createBrainMcp(
    {
      runDir,
      executor: openExecutor,
      home: "/Users/alice",
      onStage: () => {},
    },
    (ext) => registry.install(ext),
  );
  activeMcps.push(mcp);
  mcp.refresh();
  await mcp.whenSettled();

  expect(existsSync(marker)).toBe(false);
  expect(registry.snapshot().tools()).toEqual([]);
  const line = mcp.statusLine() ?? "";
  expect(line).toContain("sudo_bad (refused: command: Bash: privilege escalation (sudo))");
  expect(line).toContain("gh_bad (refused: command: Bash: the GitHub CLI acts as the owner (gh))");
  expect(line).toContain("key_ref (refused: env.K: $OPENAI_API_KEY is not in the kept environment)");
  expect(line).toContain("auth_bad (refused: auth: auth sends a provider key)");
  expect(line).toContain("sse_bad (refused:");
  expect(line).not.toContain("disabled_srv");
});

test("absent file and empty mcpServers add nothing; trailing comma and missing mcpServers report the file and error with no other deferred tool and close prior servers", async () => {
  const runDir = makeRunDir();
  const closedMarker = join(runDir, "prior.closed");
  const registry = createRegistry();
  const catalog = startToolCatalog(registry, join(runDir, "features"), () => undefined, {
    runDir,
    executor: openExecutor,
    home: "/Users/alice",
    onStage: () => {},
  });
  activeMcps.push(catalog);

  // Absent file adds nothing.
  expect(await catalog.deferredLine(async () => [])).toBeUndefined();

  // Empty mcpServers adds nothing.
  writeMcpJson(runDir, { mcpServers: {} });
  expect(await catalog.deferredLine(async () => [])).toBeUndefined();

  // Connect a real server first.
  writeMcpJson(runDir, {
    mcpServers: {
      prior: { command: BUN_BIN, args: ["run", FAKE_SERVER, "--tools", "echo", "--closed", closedMarker] },
    },
  });
  await catalog.deferredLine(async () => []);
  await waitFor(() => registry.snapshot().tools().some((entry) => entry.tool.name === "mcp__prior__echo"));

  // Replace with a trailing-comma JSON file: closes the prior server and reports file + error with no other deferred tool.
  const filePath = join(runDir, "home", "mcp.json");
  writeMcpJson(runDir, '{"mcpServers": {"prior": {"command": "echo"},}}');
  const trailingLine = await catalog.deferredLine(async () => []);
  expect(trailingLine).toBeDefined();
  expect(trailingLine).toContain(filePath);
  expect(trailingLine!.includes("\n")).toBe(false);
  expect(registry.snapshot().tools().filter((entry) => entry.tool.name.startsWith("mcp__"))).toEqual([]);
  await waitFor(() => existsSync(closedMarker));

  // Reconnect prior, then replace with valid JSON lacking a `mcpServers` object.
  const closedMarker2 = join(runDir, "prior2.closed");
  writeMcpJson(runDir, {
    mcpServers: {
      prior: { command: BUN_BIN, args: ["run", FAKE_SERVER, "--tools", "echo", "--closed", closedMarker2] },
    },
  });
  await catalog.deferredLine(async () => []);
  await waitFor(() => registry.snapshot().tools().some((entry) => entry.tool.name === "mcp__prior__echo"));

  writeMcpJson(runDir, { other: {} });
  const missingObjLine = await catalog.deferredLine(async () => []);
  expect(missingObjLine).toBeDefined();
  expect(missingObjLine).toContain(filePath);
  expect(missingObjLine).toContain('"mcpServers" is not an object');
  expect(registry.snapshot().tools().filter((entry) => entry.tool.name.startsWith("mcp__"))).toEqual([]);
  await waitFor(() => existsSync(closedMarker2));
});

test("stdio server env contains only KEPT_ENV and entry values; ${VAR} reads KEPT_ENV only and !command output stays out of logs", async () => {
  const runDir = makeRunDir();
  const cmdSecret = ["val", "cmd", "token", "98765"].join("-");
  const gatewaySecret = ["gw", "secret", "leak", "test"].join("-");
  writeMcpJson(runDir, {
    mcpServers: {
      envcheck: {
        command: BUN_BIN,
        args: ["run", FAKE_SERVER, "--tools", "dump_env"],
        env: {
          FROM_ENTRY: "plain-value",
          FROM_KEPT: "${HOME}/sub",
          ESCAPED: "$$OPENAI_API_KEY",
          FROM_CMD: `!echo ${cmdSecret}`,
        },
      },
    },
  });

  const registry = createRegistry();
  const stages: { stage: string; fields: Record<string, unknown> }[] = [];
  const mcp = createBrainMcp(
    {
      runDir,
      executor: openExecutor,
      home: "/Users/alice",
      onStage: (stage, fields = {}) => stages.push({ stage, fields }),
      env: () => ({
        PATH: process.env.PATH,
        HOME: "/Users/alice",
        TMPDIR: tmpdir(),
        LANG: "en_US.UTF-8",
        OPENAI_API_KEY: gatewaySecret,
        GEMINI_API_KEY: gatewaySecret,
        EXTRA_GATEWAY_VAR: "must-not-leak",
      }),
    },
    (ext) => registry.install(ext),
  );
  activeMcps.push(mcp);
  mcp.refresh();
  await mcp.whenSettled();

  const dump = registry.snapshot().tools().find((entry) => entry.tool.name === "mcp__envcheck__dump_env")!.tool;
  const result = await dump.execute({}, fakeApi, BACKGROUND_CONTEXT);
  expect(result.isError).toBeUndefined();
  const parsed = JSON.parse(result.output?.[0]?.type === "text" ? result.output[0].text : "{}") as {
    keys: string[];
    values: Record<string, string>;
  };

  expect(parsed.values.FROM_ENTRY).toBe("plain-value");
  expect(parsed.values.FROM_KEPT).toBe("/Users/alice/sub");
  expect(parsed.values.ESCAPED).toBe("$OPENAI_API_KEY");
  expect(parsed.values.FROM_CMD).toBe(cmdSecret);
  expect(parsed.values.OPENAI_API_KEY).toBeUndefined();
  expect(parsed.values.GEMINI_API_KEY).toBeUndefined();
  expect(parsed.values.EXTRA_GATEWAY_VAR).toBeUndefined();

  const allowed = new Set([...KEPT_ENV, "FROM_ENTRY", "FROM_KEPT", "ESCAPED", "FROM_CMD", "__CF_USER_TEXT_ENCODING"]);
  const leaked = parsed.keys.filter((key) => !allowed.has(key) && !key.startsWith("LC_") && key !== "PWD" && key !== "SHLVL" && key !== "_");
  expect(leaked).toEqual([]);
  expect(JSON.stringify(stages)).not.toContain(cmdSecret);
  expect(mcp.statusLine()).toBeUndefined();
});

test("oauth and HTTP 401 report needs sign-in; failed connects stay in the line without retrying until changed; call 401 closes server for reconnect", async () => {
  const runDir = makeRunDir();
  const tokenFile = join(runDir, "token.txt");
  writeFileSync(tokenFile, "tok-v1");
  writeMcpJson(runDir, {
    mcpServers: {
      with_oauth: { url: "https://oauth.example/mcp", oauth: { clientId: "cid" } },
      http_401: { url: "https://auth.example/mcp" },
      bad_bin: { command: join(runDir, "nonexistent-mcp-binary") },
      refresh_tok: {
        url: "https://token.example/mcp",
        headers: { Authorization: `!cat ${tokenFile}` },
      },
    },
  });

  const seenAuthHeaders: string[] = [];
  let tokenCallCount = 0;
  const fakeFetch: McpFetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.href;
    if (url.includes("auth.example")) {
      return new Response("Unauthorized", { status: 401, headers: { "WWW-Authenticate": 'Bearer realm="mcp"' } });
    }
    if (init?.method === "GET") return new Response(null, { status: 405 });
    if (init?.method === "DELETE") return new Response(null, { status: 204 });
    const headers = new Headers(init?.headers);
    const auth = headers.get("authorization") ?? "";
    const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as { id?: number; method?: string };
    if (body.method === "initialize") {
      seenAuthHeaders.push(auth);
      return Response.json({
        jsonrpc: "2.0",
        id: body.id,
        result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "tok", version: "1.0.0" } },
      });
    }
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (body.method === "tools/list") {
      return Response.json({
        jsonrpc: "2.0",
        id: body.id,
        result: { tools: [{ name: "ping", description: "Ping", inputSchema: { type: "object", properties: {} } }] },
      });
    }
    if (body.method === "tools/call") {
      tokenCallCount += 1;
      // First call simulates expired token (401 -> McpAuthRequiredError); reconnect fetches tok-v2.
      if (auth === "tok-v1") {
        return new Response("Expired", { status: 401, headers: { "WWW-Authenticate": 'Bearer error="invalid_token"' } });
      }
      return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: `ok:${auth}` }] } });
    }
    return new Response("Not found", { status: 404 });
  };

  const stages: { stage: string; fields: Record<string, unknown> }[] = [];
  const registry = createRegistry();
  const mcp = createBrainMcp(
    {
      runDir,
      executor: openExecutor,
      home: "/Users/alice",
      onStage: (stage, fields = {}) => stages.push({ stage, fields }),
      fetch: fakeFetch,
    },
    (ext) => registry.install(ext),
  );
  activeMcps.push(mcp);
  mcp.refresh();
  await mcp.whenSettled();

  const line = mcp.statusLine() ?? "";
  expect(line).toContain("with_oauth (needs sign-in)");
  expect(line).toContain("http_401 (needs sign-in)");
  expect(line).toContain("bad_bin (");
  expect(line).not.toContain("refresh_tok");

  // Failed connect keeps its error without retrying on unchanged file.
  const failCountBefore = stages.filter((line) => line.stage === "mcp_connect_failed" && line.fields.server === "bad_bin").length;
  mcp.refresh();
  await mcp.whenSettled();
  const failCountAfter = stages.filter((line) => line.stage === "mcp_connect_failed" && line.fields.server === "bad_bin").length;
  expect(failCountAfter).toBe(failCountBefore);

  // Calling refresh_tok with expired tok-v1 throws McpAuthRequiredError and closes the server.
  const ping1 = registry.snapshot().tools().find((entry) => entry.tool.name === "mcp__refresh_tok__ping")!.tool;
  const expiredResult = await ping1.execute({}, fakeApi, BACKGROUND_CONTEXT);
  expect(expiredResult.isError).toBe(true);
  expect(expiredResult.output).toEqual([{ type: "text", text: "MCP tool mcp__refresh_tok__ping failed: needs sign-in." }]);
  expect(mcp.statusLine()).toContain("refresh_tok (needs sign-in)");
  expect(tokenCallCount).toBe(1);
  expect(registry.snapshot().tools().some((entry) => entry.tool.name === "mcp__refresh_tok__ping")).toBe(false);

  // Update the external token source without touching mcp.json; next refresh reconnects and resolves `!cat` anew.
  writeFileSync(tokenFile, "tok-v2");
  mcp.refresh();
  await mcp.whenSettled();
  expect(seenAuthHeaders).toEqual(["tok-v1", "tok-v2"]);
  const ping2 = registry.snapshot().tools().find((entry) => entry.tool.name === "mcp__refresh_tok__ping")!.tool;
  const okResult = await ping2.execute({}, fakeApi, BACKGROUND_CONTEXT);
  expect(okResult.isError).toBeUndefined();
  expect(okResult.output).toEqual([{ type: "text", text: "ok:tok-v2" }]);
});

function startHttpMcp(runDir: string, fetch: McpFetch) {
  const registry = createRegistry();
  const stages: { stage: string; fields: Record<string, unknown> }[] = [];
  const mcp = createBrainMcp(
    { runDir, executor: openExecutor, home: "/Users/alice", fetch, onStage: (stage, fields = {}) => stages.push({ stage, fields }) },
    (ext) => registry.install(ext),
  );
  activeMcps.push(mcp);
  mcp.refresh();
  return { mcp, registry, stages };
}

// Mirrors pi-mcp's StreamableHttpTransport request handling (dist/transports/streamable-http.js).
function pingHttpFetch(respond: (method: string, headers: Headers, id?: number) => Response | undefined): McpFetch {
  return async (_input, init) => {
    const headers = new Headers(init?.headers);
    if (init?.method === "GET") return new Response(null, { status: 405 });
    if (init?.method === "DELETE") return respond("DELETE", headers) ?? new Response(null, { status: 204 });
    const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as { method: string; id?: number };
    const response = respond(body.method, headers, body.id);
    if (response !== undefined) return response;
    if (body.method === "initialize") {
      return Response.json({
        jsonrpc: "2.0",
        id: body.id,
        result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "ping", version: "1.0.0" } },
      });
    }
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (body.method === "tools/list") {
      return Response.json({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "ping", inputSchema: { type: "object" } }] } });
    }
    if (body.method === "tools/call") {
      return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "ok" }] } });
    }
    return new Response("Not found", { status: 404 });
  };
}

function startEchoingHttpMcp(failMethod: "initialize" | "tools/call", marker: string) {
  const runDir = makeRunDir();
  const tokenFile = join(runDir, "token.txt");
  writeFileSync(tokenFile, marker);
  writeMcpJson(runDir, {
    mcpServers: { echo: { url: "https://echo.example/mcp", headers: { Authorization: `!cat '${tokenFile}'` } } },
  });
  const rejectedHeaders: (string | null)[] = [];
  const fetch = pingHttpFetch((method, headers) => {
    if (method !== failMethod) return;
    const authorization = headers.get("authorization");
    rejectedHeaders.push(authorization);
    return Response.json({ detail: [{
      type: "string_pattern_mismatch",
      loc: ["header", "authorization"],
      msg: "String should match pattern",
      input: authorization,
    }] }, { status: 422 });
  });
  return { ...startHttpMcp(runDir, fetch), rejectedHeaders };
}

// Purpose: a connect failure reports the HTTP status without exposing the echoed Authorization value.
test("a 422 on initialize keeps the response body out of the status line and stages", async () => {
  const marker = "secret-tok-422";
  const { mcp, stages, rejectedHeaders } = startEchoingHttpMcp("initialize", marker);
  await mcp.whenSettled();

  expect(rejectedHeaders).toEqual([marker]);
  expect(mcp.statusLine()).toContain("MCP HTTP request failed with status 422");
  expect(mcp.statusLine()).not.toContain(marker);
  expect(stages.find((line) => line.stage === "mcp_connect_failed")?.fields.error).toBe("MCP HTTP request failed with status 422");
  expect(JSON.stringify(stages)).not.toContain(marker);
});

// Purpose: a call failure reports the HTTP status without exposing the echoed Authorization value.
test("a 422 on tools/call keeps the response body out of the result and stages", async () => {
  const marker = "secret-tok-422";
  const { mcp, registry, stages, rejectedHeaders } = startEchoingHttpMcp("tools/call", marker);
  await mcp.whenSettled();

  const ping = registry.snapshot().tools().find((entry) => entry.tool.name === "mcp__echo__ping")!.tool;
  const result = await ping.execute({}, fakeApi, BACKGROUND_CONTEXT);
  expect(rejectedHeaders).toEqual([marker]);
  expect(result.isError).toBe(true);
  expect(result.output).toEqual([{ type: "text", text: "MCP HTTP request failed with status 422" }]);
  expect(JSON.stringify(stages)).not.toContain(marker);
});

// Purpose: a call that meets an expired session removes its tool until an unchanged-file refresh opens a new session.
test("a 404 with a session id closes the old session and reconnects on the next refresh", async () => {
  const runDir = makeRunDir();
  writeMcpJson(runDir, { mcpServers: { stateful: { url: "https://session.example/mcp" } } });
  const initializeSessions: (string | null)[] = [];
  const callSessions: (string | null)[] = [];
  const closedSessions: (string | null)[] = [];
  const fetch = pingHttpFetch((method, headers, id) => {
    const sessionId = headers.get("Mcp-Session-Id");
    if (method === "initialize") {
      initializeSessions.push(sessionId);
      // pi-mcp treats a 404 as session expiry only after capturing a session id.
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "ping", version: "1.0.0" } },
      }, { headers: { "Mcp-Session-Id": `s-${initializeSessions.length}` } });
    }
    if (method === "DELETE") closedSessions.push(sessionId);
    if (method === "tools/call") {
      callSessions.push(sessionId);
      if (sessionId === "s-1") return new Response("Session no longer exists", { status: 404 });
    }
  });
  const { mcp, registry, stages } = startHttpMcp(runDir, fetch);
  await mcp.whenSettled();

  const ping = () => registry.snapshot().tools().find((entry) => entry.tool.name === "mcp__stateful__ping")?.tool;
  const expired = await ping()!.execute({}, fakeApi, BACKGROUND_CONTEXT);
  expect(expired.isError).toBe(true);
  expect(expired.output).toEqual([{ type: "text", text: "MCP tool mcp__stateful__ping failed: session expired." }]);
  expect(stages.filter((line) => line.stage === "mcp_call").map((line) => line.fields.status)).toEqual(["error"]);
  expect(ping()).toBeUndefined();
  expect(closedSessions).toEqual(["s-1"]);
  expect(mcp.statusLine()).toContain("stateful (session expired)");
  expect(initializeSessions).toEqual([null]);

  mcp.refresh();
  await mcp.whenSettled();
  expect(initializeSessions).toEqual([null, null]);
  const result = await ping()!.execute({}, fakeApi, BACKGROUND_CONTEXT);
  expect(callSessions).toEqual(["s-1", "s-2"]);
  expect(result.isError).toBeUndefined();
  expect(result.output).toEqual([{ type: "text", text: "ok" }]);
});

test("changing mcp.json adds tools, removing an entry closes its server, and an exited server reconnects on the next read with the file unchanged", async () => {
  const runDir = makeRunDir();
  const startedA = join(runDir, "a.started");
  const closedA = join(runDir, "a.closed");
  const startedB = join(runDir, "b.started");

  writeMcpJson(runDir, {
    mcpServers: {
      alpha: {
        command: BUN_BIN,
        args: ["run", FAKE_SERVER, "--tools", "echo,exit_now", "--started", startedA, "--closed", closedA],
      },
    },
  });

  const registry = createRegistry();
  const mcp = createBrainMcp(
    {
      runDir,
      executor: openExecutor,
      home: "/Users/alice",
      onStage: () => {},
    },
    (ext) => registry.install(ext),
  );
  activeMcps.push(mcp);

  mcp.refresh();
  await mcp.whenSettled();
  expect(registry.snapshot().tools().map((entry) => entry.tool.name)).toContain("mcp__alpha__echo");
  expect(readFileSync(startedA, "utf8").trim().split("\n").length).toBe(1);

  // Crash alpha via exit_now; onClose removes its tools and marks it disconnected.
  const crash = registry.snapshot().tools().find((entry) => entry.tool.name === "mcp__alpha__exit_now")!.tool;
  const crashResult = await crash.execute({}, fakeApi, BACKGROUND_CONTEXT);
  expect(crashResult.isError).toBe(true);
  await waitFor(() => !registry.snapshot().tools().some((entry) => entry.tool.name === "mcp__alpha__echo"));

  // Next refresh reconnects the exited server with the file unchanged.
  mcp.refresh();
  await mcp.whenSettled();
  expect(registry.snapshot().tools().map((entry) => entry.tool.name)).toContain("mcp__alpha__echo");
  expect(readFileSync(startedA, "utf8").trim().split("\n").length).toBe(2);

  // Change mcp.json: remove alpha, add beta with `extra` tool.
  writeMcpJson(runDir, {
    mcpServers: {
      beta: {
        command: BUN_BIN,
        args: ["run", FAKE_SERVER, "--tools", "extra", "--started", startedB],
      },
    },
  });

  mcp.refresh();
  await mcp.whenSettled();
  await waitFor(() => existsSync(closedA));
  const names = registry.snapshot().tools().map((entry) => entry.tool.name);
  expect(names).not.toContain("mcp__alpha__echo");
  expect(names).toContain("mcp__beta__extra");
  expect(existsSync(startedB)).toBe(true);
});

test("each stdio server gets only the shared keys bound to its name; an unbound key reference is refused (k-mcpkey-1)", async () => {
  const runDir = makeRunDir();
  const keyHome = join(runDir, "keys");
  mkdirSync(keyHome, { recursive: true });
  const valueA = ["scoped", "a", "value", "111"].join("-");
  const valueB = ["scoped", "b", "value", "222"].join("-");
  writeFileSync(join(keyHome, "shared-keys.json"), JSON.stringify({ KEY_A: valueA, KEY_B: valueB, KEY_C: "unbound-value-333" }));
  writeFileSync(join(keyHome, "mcp-key-scopes.json"), JSON.stringify({ a: ["KEY_A"], b: ["KEY_B"], c: ["KEY_A"] }));
  const dumpEnv = { command: BUN_BIN, args: ["run", FAKE_SERVER, "--tools", "dump_env"] };
  writeMcpJson(runDir, {
    mcpServers: {
      a: { ...dumpEnv, env: { FROM_A: "x-${KEY_A}" } },
      b: dumpEnv,
      c: { ...dumpEnv, env: { STOLEN: "$KEY_B" } },
    },
  });
  const registry = createRegistry();
  const stages: { stage: string; fields: Record<string, unknown> }[] = [];
  const mcp = createBrainMcp(
    {
      runDir,
      executor: openExecutor,
      home: "/Users/alice",
      keyHome,
      onStage: (stage, fields = {}) => stages.push({ stage, fields }),
      env: () => ({ PATH: process.env.PATH, HOME: "/Users/alice", KEY_A: "inherited", KEY_B: "inherited" }),
    },
    (ext) => registry.install(ext),
  );
  activeMcps.push(mcp);
  mcp.refresh();
  await mcp.whenSettled();

  const dump = async (server: string) => {
    const tool = registry.snapshot().tools().find((entry) => entry.tool.name === `mcp__${server}__dump_env`)!.tool;
    const result = await tool.execute({}, fakeApi, BACKGROUND_CONTEXT);
    return (JSON.parse(result.output?.[0]?.type === "text" ? result.output[0].text : "{}") as { values: Record<string, string> }).values;
  };
  const envA = await dump("a");
  expect(envA.KEY_A).toBe(valueA);
  expect(envA.FROM_A).toBe(`x-${valueA}`);
  expect(envA.KEY_B).toBeUndefined();
  expect(envA.KEY_C).toBeUndefined();
  const envB = await dump("b");
  expect(envB.KEY_B).toBe(valueB);
  expect(envB.KEY_A).toBeUndefined();
  expect(mcp.statusLine()).toBe("MCP servers with no tools: c (refused: env.STOLEN: $KEY_B is not in the kept environment or bound to this server).");
  expect(JSON.stringify(stages)).not.toContain(valueA);
  expect(JSON.stringify(stages)).not.toContain(valueB);
});
