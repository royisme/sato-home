// The pi backend of the executor seam (x-b): `pi --mode rpc` as a child in its own process group,
// JSONL commands on its stdin and session events on its stdout. The event shapes follow
// src/claude/executor.ts on purpose, so the controller, the approval bridge and recovery are
// unchanged; only the wire differs (pi 1.5.0 `docs/rpc.md`, `rpc-commands.md`, `json.md` and
// `rpc-extension-ui.md`).
//
// What differs from Claude and why:
// - pi has no `canUseTool` callback, so the approval gate is an extension file the child loads with
//   `-e` (pi-approval-ext.ts). A dialog there arrives here as `extension_ui_request`, becomes the
//   `approval_request` event, and `answer()` writes the matching `extension_ui_response`.
// - pi emits no session header in RPC mode, so `init` comes from a `get_state` command.
// - A "result" is `agent_settled`: neither `agent_end` nor a turn end means pi is done.
//
// Split by responsibility: this file owns the child, its commands and the handle; pi-events.ts turns
// each record of the child's stdout into task events and updates the run state both share.

import { spawn } from "node:child_process";
import { join } from "node:path";
import { brief } from "./brief";
import { mcpFile, mcpLoadPlan } from "./mcp-load";
import { loadMcpKeyScopes } from "../config/mcp-key-scope";
import { compileOwnerStops } from "../claude/hard-stops";
import { KEPT_ENV, PROVIDER_ENV } from "./pi-env";
import { readPiLines, spawnPi, type PiSpawn } from "./pi-process";
import { createWireHandler, newPiState } from "./pi-events";
import type { Wire } from "./pi-wire";
import { config } from "../config";
import { homeDir } from "../config/store";
import { recordPrompt } from "../ops/prompt-record";
import { FIXED_LINES } from "../voice/fixed-lines";
import { withOwnerWords } from "./owner-words";
import { blockedHostsOf } from "./net-grant";
import { buildSandboxSettings, piAuthLock, wrapCommand, writeSettingsFile } from "./sandbox";
import type { StartTaskParams, TaskEvent, TaskHandle } from "./types";

export type { PiSpawn } from "./pi-process";
export { KEPT_ENV, PROVIDER_ENV } from "./pi-env";

/** pi's tools for the agent's MCP servers (k-ext-1): codemode, tool search, the resource tools and every server tool. */
const MCP_TOOLS = ",codemode,tool_search,list_mcp_resources,list_mcp_resource_templates,read_mcp_resource,mcp__*";

/** Give pi time to dispose its session and close MCP transports, which can take up to 2.5 s (k-ext-2). */
const SHUTDOWN_WAIT_MS = 5000;

/** This backend's own knobs: none beyond the seam, whose `home` is the task scope. */
export type PiStartParams = StartTaskParams & {
  writeGrants?: string[];
  /** The hosts granted to this task alone (s-net-1), added to the config's allowlist. */
  networkGrants?: string[];
  retryCall?: { tool: string; input: unknown };
  /** What the model is told about the approved call (s-sbx-2): the default names the approval. */
  retryNote?: string;
  /** The skill review (s-loop-4): open a copy of this finished session (`--fork`) instead of a new one. */
  forkSessionId?: string;
  /** pi's `-t` list; absent, the task's fixed list. The review gets no shell. */
  tools?: string;
  /** Sent as the first prompt in place of the brief. */
  prompt?: string;
};

/** Injected by tests so nothing here needs a real `pi` or a model. */
export type PiDeps = {
  spawn?: PiSpawn;
  /** `config.models.executor` unless a test pins one. */
  model?: string;
  /** Defaults to `pi` on PATH. */
  command?: string;
  /** The approval extension; defaults to the file next to this one. */
  extensionPath?: string;
  /** The ask extension (s-ask-1); defaults to the file next to this one. */
  askExtensionPath?: string;
  /** `process.kill(-pgid, signal)`: the child leads its own group, so its pgid is its pid. */
  killGroup?: (pgid: number, signal: string) => void;
  /** How long a cancel waits for the abort's own result before closing stdin. */
  cancelWaitMs?: number;
  /** How long a cancel gives pi to exit after closing stdin. */
  shutdownWaitMs?: number;
  sandbox?: "srt" | "off";
  srtCommand?: string;
  settingsDir?: string;
  /** Called with each host srt's stderr says the allowlist refused (s-net-1). */
  onBlockedHost?: (host: string) => void;
};

export function startPiSession(params: PiStartParams, deps: PiDeps = {}): TaskHandle {
  const run = deps.spawn ?? spawn;
  const command = deps.command ?? "pi";
  const model = deps.model ?? config.models.executor;
  const extensionPath = deps.extensionPath ?? new URL("./pi-approval-ext.ts", import.meta.url).pathname;
  const askExtensionPath = deps.askExtensionPath ?? new URL("./pi-ask-ext.ts", import.meta.url).pathname;
  const killGroup =
    deps.killGroup ??
    ((pgid: number, signal: string) => {
      process.kill(-pgid, signal);
    });
  const cancelWaitMs = deps.cancelWaitMs ?? 5000;
  const home = params.home ?? params.env.HOME ?? "";
  const sandbox = deps.sandbox ?? config.executor.sandbox;
  /** The quote block of this task's own ring (s-aud-2); a session without a task id has none. */
  const ownerWords = (text: string) => withOwnerWords(params.taskId ?? "", text);

  // Only our own extensions and the tools the task scope knows: the owner's global extensions and
  // MCP servers would run code that never passes the approval gate (claude/executor.ts makes the same
  // cut with `settingSources` and its tool list). Explicit `-e` paths still load under --no-extensions.
  // `--tools` replaces the whole selection (pi `docs/cli.md`), so our own ask tool is named there:
  // a tool the list does not name never reaches the model.
  // k-ext-1: the agent's own MCP servers, judged by the load guard with this task's scope (the scope
  // pi-approval-ext.ts builds from the env below). A task with a kept server loads pi-mcp-ext.ts and
  // pi's codemode and tool search, and names their tools; `--no-mcp` stays, so pi reads no file of the owner's.
  // k-mcpkey-1: with the owner's per-server key scopes, so a server that names only its bound keys is kept here too.
  const keysHome = homeDir();
  const file = mcpFile(params.root);
  const mcp = { file, plan: mcpLoadPlan(file, {
    root: params.root,
    cwd: params.cwd,
    home,
    ...(sandbox === "srt" ? { sandboxed: true } : { open: true }),
    ownerStops: compileOwnerStops(config.executor.hardStops),
    ...(params.skillRoot === undefined ? {} : { skillRoot: params.skillRoot }),
  }, { scopes: loadMcpKeyScopes(keysHome).scopes }) };
  const withMcp = params.tools === undefined && mcp.plan.servers.length > 0;
  const args = [
    "--mode",
    "rpc",
    "--model",
    model,
    "-e",
    extensionPath,
    "-e",
    askExtensionPath,
    ...(withMcp ? ["-e", new URL("./pi-mcp-ext.ts", import.meta.url).pathname, "-e", "builtin:codemode", "-e", "builtin:tool-search"] : []),
    "--no-extensions",
    "--no-mcp",
    "-t",
    // host_exec only with the sandbox: without it pi's own bash already runs on the host through the gate.
    params.tools ?? `bash,read,write,edit,ask_owner,report_progress,report_finding,web_search,web_fetch,run_feature${sandbox === "srt" ? ",host_exec" : ""}${withMcp ? MCP_TOOLS : ""}`,
    // The project-trust question is a dialog in RPC mode, and nothing here answers one: ignore the
    // project's own resources rather than hang on startup. (Clients that would answer `select` too
    // could trust the project; the approval gate stays ours either way.)
    "--no-approve",
  ];
  // The shared skill library and nothing else: `--no-skills` drops the owner's own ~/.agents/skills.
  if (params.skillRoot !== undefined) args.push("--no-skills", "--skill", join(params.skillRoot, "skills"));
  // Only a resume or a fork names a session: a new task lets pi create its own, which `get_state` reports.
  if (params.forkSessionId !== undefined) args.push("--fork", params.forkSessionId);
  else if (params.resumeSessionId !== undefined) args.push("--session", params.resumeSessionId);

  const settings = sandbox === "srt"
    ? writeSettingsFile(
        buildSandboxSettings(params, config.executor, [...(params.writeGrants ?? []), piAuthLock(params)], params.networkGrants),
        deps.settingsDir,
      )
    : undefined;
  const launch = settings === undefined ? { command, args }
    : wrapCommand(command, args, settings.path, params, deps.srtCommand);

  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(params.env)) {
    if (value !== undefined && (KEPT_ENV.includes(key) || PROVIDER_ENV.includes(key))) env[key] = value;
  }
  // The extension's half of the task scope: the task's directory (pi's cwd), the agent home that bounds
  // it, and the home whose key files never open. None of these is a secret.
  env.HOMEAGENT_SCOPE_ROOT = params.root;
  env.HOMEAGENT_HOME = home;
  // The owner's standing Bash rules (s-sbx-5): the config is the gateway's; the child gets the list.
  env.HOMEAGENT_HARD_STOPS = JSON.stringify(config.executor.hardStops);
  if (params.skillRoot !== undefined) env.HOMEAGENT_SKILL_ROOT = params.skillRoot;
  // The file pi-mcp-ext.ts reads again in the child: a path, not a secret.
  if (withMcp) env.HOMEAGENT_MCP_FILE = mcp.file;
  // Where pi-mcp-ext.ts reads the key scopes and shared keys (k-mcpkey-1): HOMEAGENT_HOME above is the scope's home.
  if (withMcp) env.HOMEAGENT_KEYS_HOME = keysHome;
  // Which gate the child runs: the OS sandbox holds the commands (s-sbx-3), or the hard stops alone do (s-open-1).
  env[settings === undefined ? "HOMEAGENT_OPEN" : "HOMEAGENT_SANDBOXED"] = "1";
  // srt names a refused host only in its debug output (s-net-1); the lines are read from stderr below.
  if (settings !== undefined) env.SRT_DEBUG = "true";

  // spawnPi gives it its own process group (`detached`), so a cancel or a restart kills the child and
  // everything it spawned; the group leader's pgid is the pid.
  const child = spawnPi(launch.command, launch.args, { cwd: params.cwd, env }, run);
  child.on("exit", () => settings?.cleanup());
  child.on("error", () => settings?.cleanup());
  const pid = child.pid;
  if (pid !== undefined) params.onSpawn?.(pid, pid);

  const queue: TaskEvent[] = [];
  /** The run state the wire handler (pi-events.ts) and this session share. */
  const state = newPiState(params.resumeSessionId);
  let notifyEvents: (() => void) | undefined;
  let finished = false;
  let exited = false;
  let cancelled = false;
  let seq = 0;
  let stderrTail = "";

  const emit = (event: TaskEvent) => {
    queue.push(event);
    notifyEvents?.();
    notifyEvents = undefined;
  };

  const write = (record: Wire) => {
    const id = typeof record.id === "string" ? record.id : `ha-${++seq}`;
    const stdin = child.stdin;
    if (stdin === null || stdin.destroyed || stdin.writableEnded) return id;
    stdin.write(`${JSON.stringify({ ...record, id })}\n`);
    return id;
  };

  const wakeAll = () => {
    for (const done of [...state.waiting.values()]) done();
    state.waiting.clear();
    state.notifyResult?.();
    state.notifyResult = undefined;
    notifyEvents?.();
    notifyEvents = undefined;
  };

  const waitForResponse = (id: string, ms: number) =>
    new Promise<boolean>((resolve) => {
      if (finished || exited) {
        resolve(false);
        return;
      }
      const timer = setTimeout(() => {
        state.waiting.delete(id);
        resolve(false);
      }, ms);
      state.waiting.set(id, () => {
        clearTimeout(timer);
        resolve(true);
      });
    });

  /** Whether a result was emitted after `since`; a child that exits first answers false. */
  const waitForResultSince = (since: number, ms: number) =>
    new Promise<boolean>((resolve) => {
      let settled = false;
      const settle = (value: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (state.notifyResult === check) state.notifyResult = undefined;
        resolve(value);
      };
      const check = () => {
        if (state.resultCount > since) settle(true);
        else if (finished || exited) settle(false);
      };
      const timer = setTimeout(() => settle(false), ms);
      state.notifyResult = check;
      check();
    });

  const onWire = createWireHandler(state, { emit, write, resumeSessionId: params.resumeSessionId, now: Date.now });

  readPiLines(child, onWire);

  // Diagnostics only, never parsed as protocol; the tail is quoted in a failure the owner hears.
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    for (const host of blockedHostsOf(chunk)) deps.onBlockedHost?.(host);
    // srt's debug lines are not the failure the tail quotes.
    const plain = chunk.split("\n").filter((line) => !line.startsWith("[SandboxDebug]")).join("\n");
    stderrTail = `${stderrTail}${plain}`.slice(-2000);
  });

  const fail = (reason: string) => {
    if (state.runOpen) {
      state.runOpen = false;
      const detail = stderrTail === "" ? "" : `: ${stderrTail.trim()}`;
      // No Pi init means the sandbox failed to launch; never retry without it.
      const started = state.initEmitted;
      const text =
        sandbox === "srt" && !started
          ? `${FIXED_LINES[config.language].sandboxStartFailed} (${reason}${detail})`
          : `${reason}${detail}`;
      // The executor never came up: the task layer tries such a task once more (s-quiet-1).
      emit({ type: "result", ok: false, text, costUsd: state.costUsd, startFailed: !started });
      state.resultCount += 1;
    }
    finished = true;
    wakeAll();
  };

  child.on("error", (error: Error) => fail(`pi could not start: ${error.message}`));
  child.on("exit", (code: number | null, signal: string | null) => {
    exited = true;
    if (cancelled) {
      // Release the abort waiters. Cancel closes the event stream after queuing its fallback.
      wakeAll();
      return;
    }
    fail(`pi exited (${signal === null ? `code ${code ?? "none"}` : signal})`);
  });

  const events: AsyncIterable<TaskEvent> = {
    async *[Symbol.asyncIterator]() {
      while (true) {
        const next = queue.shift();
        if (next) {
          yield next;
          continue;
        }
        if (finished) return;
        await new Promise<void>((resolve) => {
          notifyEvents = resolve;
        });
      }
    },
  };

  const sendPrompt = (message: string, streaming: boolean) => {
    state.lastText = "";
    // A run's result carries its own error, never the previous run's (k-promptfail-2).
    state.lastError = undefined;
    state.runOpen = true;
    write(
      streaming
        ? { type: "prompt", message, streamingBehavior: "steer" }
        : { type: "prompt", message },
    );
  };

  // The brief is the first prompt: pi starts a run on it as soon as it accepts the command.
  write({ type: "get_state" });
  const retry = params.retryCall === undefined ? "" :
    `\n\n${params.retryNote ?? "The owner approved this pending tool call. It has not executed."} Retry this exact call, then continue:\n${JSON.stringify(params.retryCall)}`;
  const input = params.prompt ?? ownerWords(brief({ ...params, mcp }, "pi") + retry);
  recordPrompt({ kind: "brief", model, system: "", tools: [], input, historyCount: 0 }, homeDir());
  sendPrompt(input, false);

  /** Stop the run pi is in, but keep the child for the next prompt (an interrupt steer). */
  const abortRun = async () => {
    const before = state.resultCount;
    // Read before the abort is written: an idle pi (after a refused prompt, or between prompts)
    // answers the abort but produces no result for it (k-promptfail-2).
    const runOpen = state.runOpen;
    const id = write({ type: "abort" });
    // `abort` answers once the session is idle; the result it produces follows, and the caller's
    // next prompt must not land in a run that has not settled.
    await waitForResponse(id, cancelWaitMs);
    if (runOpen) await waitForResultSince(before, cancelWaitMs);
  };

  const cancel = async () => {
    cancelled = true;
    state.pendingInterrupts = 0;
    await abortRun();
    // Queue the fallback before pi can exit in response to EOF.
    if (state.resultCount === 0)
      emit({ type: "result", ok: false, text: "cancel: no final result from the executor", costUsd: state.costUsd });

    // RPC shutdown closes the MCP servers in their own process groups.
    child.stdin?.end();
    if (pid !== undefined && !exited && child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((resolve) => {
        const onExit = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          child.off("exit", onExit);
          resolve();
        }, deps.shutdownWaitMs ?? SHUTDOWN_WAIT_MS);
        child.once("exit", onExit);
      });
    }
    try {
      if (pid !== undefined) killGroup(pid, "SIGKILL");
    } catch {
      // The group is already gone; nothing else to stop.
    }
    finished = true;
    wakeAll();
  };
  let cancellation: Promise<void> | undefined;

  return {
    events,
    continueWith: async (text) => {
      if (state.runOpen) write({ type: "steer", message: ownerWords(text) });
      else sendPrompt(ownerWords(text), false);
    },
    steer: async (text, mode) => {
      if (mode === "interrupt") {
        if (state.runOpen) state.pendingInterrupts += 1;
        await abortRun();
        // abortRun waited for the abort result; none came if the wait ran out.
        state.pendingInterrupts = 0;
        // An empty text is the controller's "stop this turn, keep the session" (run-task.ts's time
        // cap): it must not start a new run with nothing in it.
        if (text !== "") sendPrompt(ownerWords(text), false);
        return;
      }
      if (text === "") return;
      // Queued while pi runs, delivered after the current turn's tool calls (rpc-commands.md, `steer`).
      state.runOpen = true;
      write({ type: "steer", message: ownerWords(text) });
    },
    cancel: () => (cancellation ??= cancel()),
    answer: (requestId, decision) => {
      if (!state.parked.delete(requestId)) return;
      write({ type: "extension_ui_response", id: requestId, confirmed: decision === "allow" });
    },
    reply: (requestId, text) => {
      if (state.hostCalls.delete(requestId)) write({ type: "extension_ui_response", id: requestId, value: text });
    },
    choose: (requestId, value) => {
      if (!state.questions.has(requestId)) return false;
      // k-answer-1: an answer may be the owner's own words; only empty text is refused.
      if (value === "") return false;
      state.questions.delete(requestId);
      write(
        value === undefined
          ? { type: "extension_ui_response", id: requestId, cancelled: true }
          : { type: "extension_ui_response", id: requestId, value },
      );
      return true;
    },
    get sessionId() {
      return state.sessionId;
    },
    live: state.live,
  };
}
