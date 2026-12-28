// Owns ACP stdio sessions, fail-closed permission answers and the agy process profile (k-acp-2).
// Callers: the permission probe and future guest backend; tests replace the command with a fake agent.
import { spawn } from "node:child_process";
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { Writable } from "node:stream";
import { ClientSideConnection, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import type { SessionNotification, StopReason, ToolKind } from "@agentclientprotocol/sdk";
import type { SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import { z } from "zod";
import type { Stage } from "../ops/log";
import { withLocalBin } from "./local-bin";
import { KEPT_ENV } from "./pi-env";
import { PROTECTED_HOME, PROTECTED_WRITE } from "./protected-paths";
import type { TaskEvent } from "./types";

export type AcpPermission = { title: string; kind?: ToolKind | null; locations: string[]; rawInput?: unknown };
export type AcpOptions = {
  command: string[];
  sandbox: boolean;
  appDataDir?: string;
  authMethod?: string;
  resumeSessionId?: string;
  model?: string;
  cwd: string;
  env: Record<string, string | undefined>;
  permission?(request: AcpPermission): Promise<"allow" | "deny">;
  onUpdate?(update: SessionNotification): void;
  onStderr?(chunk: string): void;
  onStage: Stage;
};

export class AcpModelError extends Error {
  constructor(readonly model: string, readonly reason: "unknown" | "refused", message: string) {
    super(message);
    this.name = "AcpModelError";
  }
}

// SDK 1.9.0 passes newSession's response through without typing agy's models field.
const acpModels = z.object({
  currentModelId: z.string().optional(),
  availableModels: z.array(z.object({ modelId: z.string() })).optional(),
});

/**
 * k-execstream-1: an ACP guest's tool-call update as the executor seam's event, so its calls pair and
 * show in the tool stream and the pending-tool probe like pi's and Claude Code's. A call's start is a
 * `tool_use`; only a final status ends it (`completed`, or `failed` as an error). Any other update is
 * not a tool event.
 */
export function acpTaskEvent(update: SessionNotification["update"]): TaskEvent | undefined {
  if (update.sessionUpdate === "tool_call") {
    return { type: "tool_use", id: update.toolCallId, tool: update.name ?? update.kind ?? update.title, input: update.rawInput ?? {} };
  }
  if (update.sessionUpdate !== "tool_call_update") return undefined;
  if (update.status !== "completed" && update.status !== "failed") return undefined;
  return { type: "tool_result", toolUseId: update.toolCallId, text: update.title ?? "", isError: update.status === "failed" };
}

/** agy's state name, separate from the owner's CLI profile. */
export const AGY_STATE = "homeagent-acp";

export function agyStateDirs(home: string): string[] {
  return [AGY_STATE, "artifacts", "config/projects"].map((name) => {
    const dir = join(home, ".gemini", name);
    // Seatbelt can grant writes below a directory, not its creation in a denied parent.
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return realpathSync(dir);
  });
}

export function agyEnv(env: Record<string, string | undefined>, temp: string): Record<string, string | undefined> {
  return {
    ...withLocalBin(Object.fromEntries(KEPT_ENV.map((name) => [name, env[name]]))),
    TMPDIR: temp,
    CLAUDE_CODE_TMPDIR: temp, // Keep srt from replacing TMPDIR with its own directory.
    WSL_DISTRO_NAME: "homeagent", // Use file-based OAuth storage, not the shared macOS Keychain.
  };
}

export function agySrtSettings({ work, temp, home, hosts }: {
  work: string; temp: string; home: string; hosts: string[];
}): SandboxRuntimeConfig {
  return {
    network: { allowedDomains: hosts, deniedDomains: [] },
    filesystem: {
      allowWrite: [realpathSync(work), realpathSync(temp), ...agyStateDirs(home)],
      denyRead: [...PROTECTED_HOME.map((path) => join(home, path)), join(work, ".env*"), join(work, "**/.env*")],
      denyWrite: PROTECTED_WRITE.map((path) => join(home, path)),
    },
  };
}

export function acpArgs({ sandbox, appDataDir }: { sandbox: boolean; appDataDir?: string }): string[] {
  // Reject paths; agy should only see a bare state name.
  if (appDataDir !== undefined && !/^[a-z0-9-]+$/.test(appDataDir)) throw new Error("Invalid ACP appDataDir");
  return ["acp", ...sandbox ? ["--sandbox"] : [], ...appDataDir === undefined ? [] : [`--app-data-dir=${appDataDir}`]];
}

export async function openAcp(options: AcpOptions): Promise<{
  sessionId: string;
  prompt(text: string, signal?: AbortSignal): Promise<{ stopReason: StopReason; text: string }>;
  close(): Promise<void>;
}> {
  const [command, ...prefix] = options.command;
  if (!command) throw new Error("ACP command is empty");
  const stage: Stage = (name, fields) => {
    try { options.onStage(name, fields); } catch { /* Observation must not fail the session. */ }
  };
  const args = acpArgs(options);
  const started = performance.now();
  const child = spawn(command, [...prefix, ...args], {
    cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-2000);
    try { options.onStderr?.(chunk); } catch { /* Observation must not fail the session. */ }
  });
  const exited = new Promise<void>((resolve) => {
    child.once("error", () => { /* The stream boundary reports spawn failure to initialize. */ });
    child.once("exit", (code) => { stage("acp_closed", { code }); });
    child.once("close", () => resolve());
  });
  let closing: Promise<void> | undefined;
  function close(): Promise<void> {
    return closing ??= (async () => {
      if (child.exitCode !== null || child.signalCode !== null) return exited;
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
      try { await exited; } finally { clearTimeout(timer); }
    })();
  }
  let chunks: string[] | undefined;
  const connection = new ClientSideConnection(() => ({
    async requestPermission(request) {
      const detail: AcpPermission = {
        title: request.toolCall.title ?? "",
        kind: request.toolCall.kind,
        locations: (request.toolCall.locations ?? []).map((location) => location.path),
        rawInput: request.toolCall.rawInput,
      };
      let answer: "allow" | "deny" = "deny";
      try { answer = await options.permission?.(detail) ?? "deny"; } catch { /* A failed gate denies. */ }
      const option = request.options.find((value) => value.kind === (answer === "allow" ? "allow_once" : "reject_once"));
      stage("acp_permission", { kind: detail.kind, answer });
      return { outcome: option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" } };
    },
    sessionUpdate(notification) {
      const update = notification.update;
      if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
        chunks?.push(update.content.text);
      }
      options.onUpdate?.(notification);
    },
  }), ndJsonStream(Writable.toWeb(child.stdin), new ReadableStream<Uint8Array>({
    async start(controller) {
      for await (const chunk of child.stdout) controller.enqueue(chunk);
      controller.close();
    },
  })));
  const { authMethod, resumeSessionId, model, cwd } = options;
  const loaded = resumeSessionId !== undefined;
  let sessionId: string;
  let includeStderr = true;
  try {
    const initialized = await connection.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    // Keep the original init/new-session stderr diagnostics without replacing a load error.
    includeStderr = false;
    if (authMethod !== undefined) {
      if (!initialized.authMethods?.some(({ id }) => id === authMethod)) {
        throw new Error(`agent does not offer sign-in method ${authMethod}`);
      }
      const authStarted = performance.now();
      await connection.authenticate({ methodId: authMethod });
      stage("acp_auth", { method: authMethod, ms: Math.round(performance.now() - authStarted) });
    }
    const loadSession = initialized.agentCapabilities?.loadSession === true;
    let models: z.infer<typeof acpModels> | undefined;
    if (loaded) {
      if (!loadSession) throw new Error("agent cannot load sessions");
      await connection.loadSession({ sessionId: resumeSessionId, cwd, mcpServers: [] });
      sessionId = resumeSessionId;
    } else {
      includeStderr = true;
      const response = await connection.newSession({ cwd, mcpServers: [] });
      includeStderr = false;
      sessionId = response.sessionId;
      models = acpModels.safeParse("models" in response ? response.models : undefined).data;
    }
    const available = models?.availableModels?.map(({ modelId }) => modelId);
    stage("acp_open", { sessionId, loadSession, loaded, ms: Math.round(performance.now() - started),
      ...models && { models: { current: models.currentModelId, available: available ?? [] } },
    });
    if (model !== undefined) {
      if (!model || (available && !available.includes(model))) {
        throw new AcpModelError(model, "unknown", `Unknown ACP model ${JSON.stringify(model)}`);
      }
      const modelStarted = performance.now();
      try {
        // agy requires the raw session/set_model method, not set_config_option (d-agymodel-1).
        await connection.extMethod("session/set_model", { sessionId, modelId: model });
      } catch (error) {
        throw new AcpModelError(model, "refused", `ACP refused model ${model}: ${error instanceof Error ? error.message : String(error)}`);
      }
      stage("acp_model", { model, ms: Math.round(performance.now() - modelStarted) });
    }
  } catch (error) {
    await close();
    if (!includeStderr || !stderr) throw error;
    throw new Error(`${error instanceof Error ? error.message : String(error)}\n${stderr}`, { cause: error });
  }
  return {
    sessionId,
    async prompt(text, signal) {
      if (chunks) throw new Error("ACP prompt already active");
      chunks = [];
      const cancel = () => {
        connection.cancel({ sessionId }).catch(() => stage("acp_cancel_failed"));
      };
      try {
        const pending = connection.prompt({ sessionId, prompt: [{ type: "text", text }] });
        signal?.addEventListener("abort", cancel, { once: true });
        if (signal?.aborted) cancel();
        const result = await pending;
        return { stopReason: result.stopReason, text: chunks.join("") };
      } finally {
        signal?.removeEventListener("abort", cancel);
        chunks = undefined;
      }
    },
    close,
  };
}
