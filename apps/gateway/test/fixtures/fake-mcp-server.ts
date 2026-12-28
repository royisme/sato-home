// Fake stdio MCP server for tests (k-brainmcp-1): speaks JSON-RPC 2.0 over stdin/stdout with no
// network. Supports configurable tool sets, startup/shutdown markers, init delay, slow/cancellable
// calls, large text output, image blocks, env inspection, and simulated crash exit.

import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};

const toolNames = (flag("--tools") ?? "echo,dump_env,slow,big,image,exit_now").split(",").filter(Boolean);
const startedFile = flag("--started");
const closedFile = flag("--closed");
const delayInitMs = Number(flag("--delay-init") ?? "0");

if (startedFile !== undefined) appendFileSync(startedFile, `${process.pid}\n`);

let closedMarked = false;
const markClosed = () => {
  if (closedMarked) return;
  closedMarked = true;
  if (closedFile !== undefined) appendFileSync(closedFile, `${process.pid}\n`);
};

process.on("SIGTERM", () => {
  markClosed();
  process.exit(0);
});

const ALL_TOOLS: Record<string, { name: string; description: string; inputSchema: Record<string, unknown> }> = {
  echo: {
    name: "echo",
    description: "Echoes the provided text back.",
    inputSchema: { properties: { text: { type: "string" } }, required: ["text"] },
  },
  dump_env: {
    name: "dump_env",
    description: "Returns the server process environment keys and values.",
    inputSchema: { type: "object", properties: {} },
  },
  slow: {
    name: "slow",
    description: "Waits for ms milliseconds before replying.",
    inputSchema: { type: "object", properties: { ms: { type: "number" } } },
  },
  big: {
    name: "big",
    description: "Returns a large 30 KB text block.",
    inputSchema: { type: "object", properties: {} },
  },
  image: {
    name: "image",
    description: "Returns a text block and an image block.",
    inputSchema: { type: "object", properties: {} },
  },
  exit_now: {
    name: "exit_now",
    description: "Exits immediately to simulate a crashed MCP server.",
    inputSchema: { type: "object", properties: {} },
  },
  extra: {
    name: "extra",
    description: "Extra tool added after config reload.",
    inputSchema: { type: "object", properties: {} },
  },
};

const send = (message: Record<string, unknown>) => {
  process.stdout.write(`${JSON.stringify(message)}\n`);
};

const pendingTimers = new Map<string, ReturnType<typeof setTimeout>>();

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const respond = (id: unknown, result: unknown) => send({ jsonrpc: "2.0", id, result });
const respondError = (id: unknown, code: number, message: string) =>
  send({ jsonrpc: "2.0", id, error: { code, message } });

const handleRequest = (id: unknown, method: string, params: Record<string, unknown>) => {
  if (method === "initialize") {
    const version = typeof params.protocolVersion === "string" ? params.protocolVersion : "2025-11-25";
    const reply = () => respond(id, {
      protocolVersion: version,
      capabilities: { tools: {} },
      serverInfo: { name: "fake-mcp", version: "1.0.0" },
    });
    if (delayInitMs > 0) setTimeout(reply, delayInitMs);
    else reply();
    return;
  }
  if (method === "tools/list") {
    respond(id, { tools: toolNames.flatMap((name) => (ALL_TOOLS[name] === undefined ? [] : [ALL_TOOLS[name]])) });
    return;
  }
  if (method === "tools/call") {
    const name = typeof params.name === "string" ? params.name : "";
    const callArgs = isRecord(params.arguments) ? params.arguments : {};
    if (name === "echo") {
      respond(id, { content: [{ type: "text", text: `echo:${String(callArgs.text ?? "")}` }] });
      return;
    }
    if (name === "dump_env") {
      respond(id, { content: [{ type: "text", text: JSON.stringify({ keys: Object.keys(process.env).sort(), values: process.env }) }] });
      return;
    }
    if (name === "slow") {
      const waitMs = typeof callArgs.ms === "number" ? callArgs.ms : 2000;
      const key = String(id);
      const timer = setTimeout(() => {
        pendingTimers.delete(key);
        respond(id, { content: [{ type: "text", text: `waited:${waitMs}` }] });
      }, waitMs);
      pendingTimers.set(key, timer);
      return;
    }
    if (name === "big") {
      respond(id, { content: [{ type: "text", text: "A".repeat(30_000) }] });
      return;
    }
    if (name === "image") {
      respond(id, {
        content: [
          { type: "text", text: "caption" },
          { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
        ],
      });
      return;
    }
    if (name === "exit_now") {
      process.exit(1);
    }
    if (name === "extra") {
      respond(id, { content: [{ type: "text", text: "from-extra" }] });
      return;
    }
    respondError(id, -32601, `Unknown tool: ${name}`);
    return;
  }
  respondError(id, -32601, `Unknown method: ${method}`);
};

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (line.trim() === "") return;
  let msg: unknown;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (!isRecord(msg) || typeof msg.method !== "string") return;
  const params = isRecord(msg.params) ? msg.params : {};
  if (msg.method === "notifications/cancelled") {
    const key = String(params.requestId);
    const timer = pendingTimers.get(key);
    if (timer !== undefined) {
      clearTimeout(timer);
      pendingTimers.delete(key);
    }
    return;
  }
  if ("id" in msg && msg.id !== undefined) {
    handleRequest(msg.id, msg.method, params);
  }
});

rl.on("close", () => {
  markClosed();
  process.exit(0);
});
