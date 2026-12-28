// The Claude executor backend owns its SDK session, event stream and approval bridge.
// Callers: executor/index.ts. Tests replace the SDK query through ClaudeStartParams.query.

import {
  query,
  type CanUseTool,
  type SDKMessage,
  type SDKUserMessage,
  type SettingSource,
  type SpawnOptions,
  type SpawnedProcess,
} from "@anthropic-ai/claude-agent-sdk";
import { spawn } from "node:child_process";
import { toolNotesRefusal } from "../agent/tool-notes";
import { config } from "../config";
import { homeDir } from "../config/store";
import { recordPrompt } from "../ops/prompt-record";
import { grantableHost, NETWORK_REASON, NETWORK_TOOL } from "../executor/net-grant";
import { withOwnerWords } from "../executor/owner-words";
import { brief } from "../executor/brief";
import { refusalOf } from "../executor/protected-paths";
import type { VerdictReport } from "../executor/pi-wire";
import { buildSandboxSettings, claudeSandbox } from "../executor/sandbox";
import type { StartTaskParams, TaskEvent, TaskHandle } from "../executor/types";
import { compileOwnerStops } from "./hard-stops";
import { decide, type Verdict } from "./policy";
import { allow, deny, target, type Scope } from "./scope";

// The seam's types live in executor/types.ts; they are re-exported here so the imports that
// predate the seam keep compiling.
export type { StartTaskParams, SteerMode, TaskEvent, TaskHandle } from "../executor/types";

export type QueryFn = typeof query;

/** The Claude Code SDK's own knobs: only this backend has a query function or setting sources. */
export type ClaudeStartParams = StartTaskParams & {
  /** Injectable so tests run offline. */
  query?: QueryFn;
  settingSources?: SettingSource[];
  /**
   * Review fork (agent/skill-review.ts): resume this finished session as a new one, with `tools`
   * and `prompt` in place of the task's tool set and brief.
   */
  forkSessionId?: string;
  tools?: string[];
  prompt?: string;
  /** The srt sandbox (s-sbx-6); absent, the owner's `executor.sandbox`. A test passes its own. */
  sandbox?: "srt" | "off";
};

// USER: the CLI finds its keychain login by the account name; without it every task says "Not logged in".
const KEPT_ENV = ["PATH", "HOME", "TMPDIR", "LANG", "USER"];

/**
 * The SDK's own spawn reports no pid, so a restart could not find the child.
 * `detached` puts the child in its own process group, so its pgid is its pid.
 */
const spawnReporting =
  (onSpawn: (pid: number, pgid: number) => void) =>
  (options: SpawnOptions): SpawnedProcess => {
    const child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
      signal: options.signal,
    });
    const pid = child.pid;
    if (pid !== undefined) onSpawn(pid, pid);
    return child as SpawnedProcess;
  };

/**
 * The executor child gets its own environment: the voice-side keys
 * (GEMINI_API_KEY, FISH_AUDIO_API_KEY, Telegram) never reach it.
 */
const childEnv = (source: Record<string, string | undefined>) =>
  Object.fromEntries(
    Object.entries(source).flatMap(([key, value]) =>
      value !== undefined && (KEPT_ENV.includes(key) || key.startsWith("ANTHROPIC_"))
        ? [[key, value] as [string, string]]
        : [],
    ),
  );

/** The input a verdict row shows: the path a file tool names or the command Bash runs — the policy's
 * own shape, never a file's content (s-sbx-5). Everything else is reported as the call gave it. */
const policyInput = (tool: string, toolInput: unknown): unknown =>
  tool === "Bash"
    ? { command: (toolInput as { command?: unknown }).command }
    : tool === "Read" || tool === "Write" || tool === "Edit"
      ? { file_path: (toolInput as { file_path?: unknown }).file_path }
      : toolInput;

/**
 * One gate decision as the `verdict` event the task layer persists (s-aud-1), built from pi's own
 * report shape (executor/pi-wire.ts) so a Claude task's rows match a pi task's field for field.
 */
const verdictEvent = (tool: string, input: unknown, verdict: Verdict): TaskEvent => {
  const report: VerdictReport = { layer: "rule", tool, input, verdict: verdict.decision, reason: verdict.reason };
  return { type: "verdict", ...report };
};

const resultEvent = (message: Extract<SDKMessage, { type: "result" }>): TaskEvent => ({
  type: "result",
  // subtype=success lied with a 404 in the probes; is_error and api_error_status did not.
  // api_error_status exists only on the success shape; absent is a clean result.
  ok: !message.is_error && !("api_error_status" in message ? message.api_error_status : null),
  text: "result" in message ? message.result : message.errors.join("; "),
  costUsd: message.total_cost_usd,
});

const toEvents = (message: SDKMessage): TaskEvent[] => {
  if (message.type === "assistant") {
    return message.message.content.flatMap((block): TaskEvent[] => {
      if (block.type === "text") return [{ type: "progress", text: block.text }];
      if (block.type === "tool_use") return [{ type: "tool_use", id: block.id, tool: block.name, input: block.input }];
      return [];
    });
  }
  if (message.type === "user" && Array.isArray(message.message.content)) {
    return message.message.content.flatMap((block): TaskEvent[] =>
      block.type === "tool_result"
        ? [
            {
              type: "tool_result",
              toolUseId: block.tool_use_id,
              text: typeof block.content === "string" ? block.content : JSON.stringify(block.content ?? ""),
            },
          ]
        : [],
    );
  }
  return [];
};

export function startTask({
  cwd,
  root,
  taskId,
  objective,
  constraints,
  acceptance,
  env,
  query: runQuery = query,
  resumeSessionId,
  forkSessionId,
  tools,
  prompt: forkPrompt,
  skillRoot,
  featuresRoot,
  home,
  sandbox = config.executor.sandbox,
  onSpawn,
  maxTurns = 200,
  newRequestId = () => `req-${crypto.randomUUID()}`,
  settingSources = ["project", "local"],
}: ClaudeStartParams): TaskHandle {
  const queue: TaskEvent[] = [];
  const input: SDKUserMessage[] = [];
  const approvals = new Map<string, (allow: boolean) => void>();
  let notifyInput: (() => void) | undefined;
  let notifyEvents: (() => void) | undefined;
  let inputOpen = true;
  let finished = false;
  let resultCount = 0;
  // Between prompts: the last result ended its turn and no new one was sent. A cancel here has
  // nothing to interrupt and nothing to wait for, so it closes at once (i36).
  let idle = false;
  let closed = false;
  // Interrupt steers whose abort result has not arrived yet: those results are not the task's end.
  let pendingInterrupts = 0;
  let notifyResult: (() => void) | undefined;
  // A resumed session is known before the init message confirms it.
  let sessionId: string | undefined = resumeSessionId;

  const wakeInput = () => {
    notifyInput?.();
    notifyInput = undefined;
  };
  const send = (text: string) => {
    idle = false;
    input.push({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null });
    wakeInput();
  };
  const emit = (event: TaskEvent) => {
    queue.push(event);
    notifyEvents?.();
    notifyEvents = undefined;
  };

  // The real SDK delivers error_during_execution only after interrupt() resolves,
  // so cancel waits for that result instead of closing and dropping it.
  const waitForResultSince = (since: number, ms: number) =>
    new Promise<boolean>((resolve) => {
      let settled = false;
      const settle = (value: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (notifyResult === check) notifyResult = undefined;
        resolve(value);
      };
      const check = () => {
        if (resultCount > since) settle(true);
        // The pump ended (child exit): no result is coming any more.
        else if (finished) settle(false);
      };
      const timer = setTimeout(() => settle(false), ms);
      notifyResult = check;
      check();
    });

  // Stays pending for the task's whole life: steer and cancel write into it.
  const prompt = (async function* () {
    while (inputOpen || input.length > 0) {
      const next = input.shift();
      if (next) {
        yield next;
        continue;
      }
      await new Promise<void>((resolve) => {
        notifyInput = resolve;
      });
    }
  })();

  // The scope pi's gate uses (executor/pi-approval-ext.ts), so both backends ask for the same classes.
  // Inside the SDK's srt sandbox (s-sbx-6) or on the host (s-open-1) a Bash command runs unless a hard stop names it.
  const sandboxed = sandbox === "srt";
  const scope: Scope = {
    root,
    cwd,
    home: home ?? env.HOME ?? "",
    sandboxed,
    open: !sandboxed,
    ownerStops: compileOwnerStops(config.executor.hardStops),
    ...(skillRoot === undefined ? {} : { skillRoot }),
  };

  // A path that can never be granted is refused before anybody is asked (as pi's gate does).
  const refusal = (tool: string, toolInput: unknown): string | undefined => {
    if (tool !== "Read" && tool !== "Write" && tool !== "Edit") return undefined;
    const file = (toolInput as { file_path?: unknown }).file_path;
    if (typeof file !== "string") return undefined;
    const real = target(scope, file);
    const reason = refusalOf(real, scope.home, root, tool === "Read" ? "read" : "write");
    return reason === undefined ? undefined : `homeagent: ${real} is ${reason}; it can never be granted.`;
  };

  // The same gate as pi's: decide() on the one scope; only an ask parks until the owner answers
  // that request id. Skill exists only here: it loads a skill of the shared library (E5).
  const canUseTool: CanUseTool = async (tool, toolInput) => {
    // The SDK's sandbox asks here when a command reaches a host the allowlist does not name
    // (s-net-1). Domains are not the owner's to approve: the task may reach a public host, with a
    // verdict row and no card; a private address is refused outright.
    if (tool === NETWORK_TOOL) {
      const host = (toolInput as { host?: unknown }).host;
      const granted = typeof host === "string" && grantableHost(host.toLowerCase());
      const verdict = granted ? allow(NETWORK_REASON) : deny(`${NETWORK_TOOL}: ${String(host)} is never granted`);
      emit(verdictEvent(tool, policyInput(tool, toolInput), verdict));
      return granted
        ? { behavior: "allow", updatedInput: toolInput }
        : { behavior: "deny", message: `homeagent: ${String(host)} is a private address or not a plain host name; it can never be granted.` };
    }
    const verdict = tool === "Skill" && skillRoot !== undefined ? allow("Skill: the shared library") : decide(tool, toolInput, scope);
    // Every decision is reported before anything else happens (s-aud-1), exactly as pi's gate does:
    // one `verdict` event per tool call, allow rows too, whatever happens next (a card, a refusal).
    emit(verdictEvent(tool, policyInput(tool, toolInput), verdict));
    if (verdict.decision === "allow") {
      // k-loadcap-1: SDK file-tool inputs have already passed their tool schema.
      const input = toolInput as { file_path: string; content: string; old_string: string; new_string: string; replace_all?: boolean };
      const reason = tool === "Write" ? toolNotesRefusal(scope, { path: input.file_path, content: input.content })
        : tool === "Edit" ? toolNotesRefusal(scope, {
          path: input.file_path, edits: [{ oldText: input.old_string, newText: input.new_string }], replaceAll: input.replace_all === true,
        }) : undefined;
      return reason === undefined ? { behavior: "allow", updatedInput: toolInput } : { behavior: "deny", message: reason };
    }
    const refused = refusal(tool, toolInput);
    if (refused !== undefined) return { behavior: "deny", message: refused };
    if (verdict.decision === "deny") return { behavior: "deny", message: verdict.reason };
    const requestId = newRequestId();
    const decision = new Promise<boolean>((resolve) => {
      approvals.set(requestId, resolve);
    });
    emit({ type: "approval_request", requestId, tool, input: toolInput });
    const allowed = await decision;
    return allowed
      ? { behavior: "allow", updatedInput: toolInput }
      : { behavior: "deny", message: "The owner denied this tool call." };
  };

  // A fork resumes the finished session under a new id; a restart resumes its own.
  const resumeFrom = forkSessionId ?? resumeSessionId;
  const session = runQuery({
    prompt,
    options: {
      cwd,
      permissionMode: "default",
      // project and local load the project's CLAUDE.md, skills and hooks. The
      // owner's own settings stay out: their permissions.allow rules may skip
      // canUseTool. canUseTool stays the only gate, so no allowedTools.
      settingSources,
      tools: tools ?? ["Read", "Write", "Edit", "Bash"],
      maxTurns,
      canUseTool,
      // The same profile pi runs under (executor/sandbox.ts), for the Bash tool; Read, Write and
      // Edit run in the CLI itself, so decide() is their only line.
      ...(sandboxed ? { sandbox: claudeSandbox(buildSandboxSettings({ cwd, root, env, home }, config.executor)) } : {}),
      env: childEnv(env),
      ...(skillRoot === undefined ? {} : { plugins: [{ type: "local" as const, path: skillRoot }], skills: "all" as const }),
      ...(forkSessionId === undefined ? {} : { forkSession: true }),
      ...(resumeFrom === undefined ? {} : { resume: resumeFrom }),
      ...(onSpawn === undefined ? {} : { spawnClaudeCodeProcess: spawnReporting(onSpawn) }),
    },
  });

  /** The quote block of this task's own ring (s-aud-2); a session without a task id has none. */
  const ownerWords = (text: string) => withOwnerWords(taskId ?? "", text);

  const initialInput = forkPrompt ?? ownerWords(brief({ objective, constraints, acceptance, skillRoot, featuresRoot, cwd }, "claude"));
  recordPrompt({ kind: "brief", model: "claude-code/default", system: "", tools: [], input: initialInput, historyCount: 0 }, homeDir());
  send(initialInput);

  // A result closes one turn, not the task: the session and its input stay open
  // for the next steer until the owner cancels or the child exits.
  const pump = (async () => {
    try {
      for await (const message of session) {
        if (message.type === "system" && message.subtype === "init") {
          sessionId = message.session_id;
          emit({ type: "init", sessionId: message.session_id });
        }
        for (const event of toEvents(message)) emit(event);
        if (message.type === "result") {
          const dropped = pendingInterrupts > 0;
          if (dropped) pendingInterrupts -= 1;
          else emit(resultEvent(message));
          resultCount += 1;
          // A dropped abort result leaves the session open: the new instruction is on its way.
          idle = !dropped;
          notifyResult?.();
          notifyResult = undefined;
        }
      }
    } catch (error) {
      // A crashed or non-zero-exit child rejects here with the CLI's own message.
      emit({ type: "result", ok: false, text: error instanceof Error ? error.message : String(error), costUsd: 0 });
    }
    finished = true;
    notifyResult?.();
    notifyResult = undefined;
    notifyEvents?.();
    notifyEvents = undefined;
  })();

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

  return {
    events,
    steer: async (text, mode) => {
      if (mode === "interrupt") {
        // Idle: nothing runs, so no abort result will come and none may be swallowed.
        if (!idle) pendingInterrupts += 1;
        await session.interrupt();
      }
      // An empty text is the time cap's "stop this turn, keep the session" (as in pi.ts).
      if (text !== "") send(ownerWords(text));
    },
    cancel: async () => {
      if (closed) return;
      // The session is idle: no run to interrupt, no result to wait for — close at once instead
      // of a dead 5 s wait after the result already arrived (i36).
      if (idle) {
        closed = true;
        inputOpen = false;
        wakeInput();
        session.close();
        return;
      }
      // The cancel's own abort result is the final one and must reach the events.
      pendingInterrupts = 0;
      const interruptedAt = resultCount;
      await session.interrupt();
      // Wait for the result interrupt() triggers before closing the session; a
      // close first would end events without the owner's final result.
      if (!(await waitForResultSince(interruptedAt, 5000)))
        emit({ type: "result", ok: false, text: "cancel: no final result from the executor", costUsd: 0 });
      inputOpen = false;
      wakeInput();
      closed = true;
      session.close();
    },
    answer: (requestId, decision) => {
      approvals.get(requestId)?.(decision === "allow");
      approvals.delete(requestId);
    },
    get sessionId() {
      return sessionId;
    },
  };
}
