// Proves the client's wire contract without a model; only acp.test.ts starts this stdio agent.
// Uses the SDK's real permission request and cancellation notification paths (dist/acp.js).
import { Writable } from "node:stream";
import { AgentSideConnection, ndJsonStream, PROTOCOL_VERSION, RequestError } from "@agentclientprotocol/sdk";
import type { PermissionOption, PromptResponse } from "@agentclientprotocol/sdk";

if (process.argv.includes("ignore-term")) process.on("SIGTERM", () => {});
let cancelled: (() => void) | undefined;
let authMethod: string | undefined;
let loadedId: string | undefined;
const models = new Map<string, string>();
const connection = new AgentSideConnection((client) => ({
  async initialize(request) {
    if (process.argv.includes("fail-init")) {
      process.stderr.write("x".repeat(2500) + "TAIL");
      throw new Error("fake initialize failed");
    }
    if (request.clientCapabilities?.terminal !== false ||
        request.clientCapabilities?.fs?.readTextFile !== false ||
        request.clientCapabilities?.fs?.writeTextFile !== false) throw new Error("Unexpected capabilities");
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: { loadSession: !process.argv.includes("no-load") },
      authMethods: [{ id: "fake-sign-in", name: "Fake" }],
    };
  },
  async authenticate({ methodId }) { authMethod = methodId; },
  async loadSession({ sessionId, mcpServers }) {
    if (mcpServers.length) throw new Error("Unexpected MCP servers");
    if (process.argv.includes("fail-load")) {
      process.stderr.write("fake load failed\n");
      throw RequestError.resourceNotFound(sessionId);
    }
    loadedId = sessionId;
    await client.sessionUpdate({ sessionId, update: {
      sessionUpdate: "agent_message_chunk", content: { type: "text", text: "replayed" },
    } });
    return {};
  },
  async newSession(request) {
    if (request.mcpServers.length) throw new Error("Unexpected MCP servers");
    return { sessionId: "fake-session", models: {
      currentModelId: "fake-default",
      availableModels: [{ modelId: "fake-default" }, { modelId: "fake-model" }],
    } };
  },
  // SDK 1.9.0 dispatches untyped requests to extMethod (dist/acp.js).
  async extMethod(method, { sessionId, modelId }) {
    if (method !== "session/set_model") throw RequestError.methodNotFound(method);
    if (process.argv.includes("trace-model")) process.stderr.write("session/set_model\n");
    if (process.argv.includes("refuse-model") || typeof sessionId !== "string" || typeof modelId !== "string") {
      throw RequestError.invalidParams(undefined, "fake model refused");
    }
    models.set(sessionId, modelId);
    return {};
  },
  async prompt(request): Promise<PromptResponse> {
    let finish!: () => void;
    const abort = new Promise<void>((resolve) => { finish = resolve; });
    cancelled = finish;
    const kinds: PermissionOption["kind"][] = ["allow_always", "reject_always", "allow_once", "reject_once"];
    const options: PermissionOption[] = kinds.map((kind) => ({
      optionId: kind, name: kind, kind,
    })).filter((option) => !process.argv.includes("no-reject") || option.kind !== "reject_once");
    const response = await Promise.race([
      client.requestPermission({ sessionId: request.sessionId, options,
        toolCall: { toolCallId: "fake-call", title: "Fake write", kind: "edit", locations: [{ path: "/tmp/fake.txt" }],
          rawInput: { command: "echo fake" } },
      }),
      abort.then(() => undefined),
    ]);
    if (!response) return { stopReason: "cancelled" };
    const outcome = response.outcome.outcome === "selected" ? response.outcome.optionId : "cancelled";
    await client.sessionUpdate({ sessionId: request.sessionId, update: {
      sessionUpdate: "agent_message_chunk", content: { type: "text",
        text: `${outcome} auth=${authMethod ?? "none"} loaded=${loadedId ?? "none"} model=${models.get(request.sessionId) ?? "none"}` },
    } });
    cancelled = undefined;
    if (process.argv.includes("self-exit")) setTimeout(() => process.exit(0), 20);
    return { stopReason: "end_turn" };
  },
  async cancel() { cancelled?.(); },
}), ndJsonStream(Writable.toWeb(process.stdout), Bun.stdin.stream()));
await connection.closed;
