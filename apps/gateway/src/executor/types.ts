// The executor seam (x-a): what the task layer drives, whichever backend runs it. The event shape,
// the handle and the start parameters are the same for pi, Codex and Claude Code; the backend-only
// knobs live in that backend's own params (`ClaudeStartParams` in claude/executor.ts).

import type { WebFetchOptions, WebSearchOptions } from "../agent/web-options";

export type TaskEvent =
  // The executor's own init message: the child exists and its session id is known. The controller
  // moves a launched task to `running` only on this event (docs/phase-1.md section 3).
  | { type: "init"; sessionId: string; model?: string }
  | { type: "progress"; text: string }
  | { type: "finding"; text: string }
  | { type: "tool_use"; id: string; tool: string; input: unknown }
  | { type: "tool_result"; toolUseId: string; text: string; isError?: boolean; durationMs?: number }
  | { type: "approval_request"; requestId: string; tool: string; input: unknown }
  // Web tools run on the gateway, which holds the search key (k-ctltools-1); no owner approval.
  // k-webtools-1: the optional parameters ride along only when the call gave them valid.
  | { type: "host_call"; requestId: string; tool: "web_search"; input: { query: string } & WebSearchOptions }
  | { type: "host_call"; requestId: string; tool: "web_fetch"; input: { url: string } & WebFetchOptions }
  // Feature programs run on the host with shared keys injected by the gateway (k-secret-2); no owner approval.
  | { type: "host_call"; requestId: string; tool: "run_feature"; input: { name: string; args: string[] } }
  // A question the executor asks the owner (s-ask-1): the owner picks a suggestion or answers in
  // their own words (k-answer-1). The answer is data in the tool result, never an approval.
  | { type: "question"; requestId: string; question: string; options: string[] }
  // The host's own report about a write grant (s-sbx-2): it refused a path that can never be
  // granted, or it let the model run the approved call again. The owner is told, and the line is
  // audited.
  | { type: "grant"; path: string; outcome: "refused" | "retried"; reason?: string }
  // One verdict the gate inside the child made on a tool call (s-aud-1), or the reviewer made on a
  // gray-zone action (s-rev-1, with its class, model and milliseconds): every decision, allow rows
  // included, becomes one `ha_verdicts` row in the task layer, so the card rate is a count and not
  // an estimate. It changes no task state and never reaches the event log.
  | {
      type: "verdict";
      layer: "rule" | "reviewer" | "owner";
      tool: string;
      input: unknown;
      verdict: "allow" | "ask" | "deny";
      reason: string;
      class?: string;
      model?: string;
      ms?: number;
    }
  | {
      type: "result";
      ok: boolean;
      text: string;
      costUsd: number;
      /**
       * The executor never started: a broken sandbox or a spawn error (s-quiet-1). The task layer
       * tries such a task once more before it tells the owner.
       */
      startFailed?: boolean;
    };

export type SteerMode = "append" | "interrupt";

/** A tool call from its `tool_use` to its `tool_result` (s-prog-1). */
export type PendingTool = {
  id: string;
  /** The tool's name: `bash`, `read`, ... */
  kind: string;
  /** Epoch milliseconds of the `tool_use`. */
  startedAt: number;
  /** A bash call's own `timeout` argument, in seconds, when the model gave one. */
  timeoutS?: number;
};

/**
 * What the executor is doing right now (s-prog-1): in memory only, per task, never persisted. The
 * session writes it from the wire and the driver reads it (agent/run-task.ts feeds the stall
 * watchdog), because a running tool call emits no task event.
 */
export type TaskLive = {
  /** The calls still running, oldest first. */
  tools: PendingTool[];
  /** The last line a running tool printed: ANSI and CR stripped, at most 60 characters. */
  line: string;
  /** Counts every change of `tools` and `line`, so a reader sees "something moved" by comparing it. */
  moves: number;
  /** Epoch milliseconds of the last change (the card's "no new output for N min"); 0 before any. */
  movedAt: number;
  /** The executor's latest report_progress call, as one line (s-prog-6); empty or absent before the first. */
  report?: string;
};

/**
 * What the host did with the owner's answer (s-sbx-2). `allowed` means the call may run, `denied`
 * that the owner said no, and `refused` that the host will not grant the path whatever the owner
 * said — the answer changed nothing and the request row says so.
 */
export type AnswerOutcome = {
  outcome: "allowed" | "denied" | "refused" | "unknown";
  /** The normalised path the request named, when it named one. */
  path?: string;
};

export type TaskHandle = {
  events: AsyncIterable<TaskEvent>;
  steer: (text: string, mode: SteerMode) => Promise<void>;
  /** Continue a goal: start a new run when idle, or steer the open run. */
  continueWith?: (text: string) => Promise<void>;
  cancel: () => Promise<void>;
  /**
   * The owner's answer for one parked request. The backend reports what it did with it (s-sbx-2),
   * so the caller can record a refused grant as refused and not as approved.
   */
  answer: (requestId: string, decision: "allow" | "deny") => AnswerOutcome | void;
  /**
   * The owner's answer for one open question (k-answer-1): a value is an option or the owner's
   * own words. Empty text is refused; `undefined` cancels the question. The result says whether
   * the answer was written.
   */
  choose?: (requestId: string, value: string | undefined) => boolean;
  /**
   * The host's answer to a host_exec or web tool dialog: the text becomes the
   * tool result the model reads. Written once per request id.
   */
  reply?: (requestId: string, text: string) => void;
  /** True for a restart's stand-in that has started no executor (k-askhold-1): `choose` would start one. */
  readonly held?: boolean;
  /** Set by the executor's init message; the id a restart resumes. */
  readonly sessionId: string | undefined;
  /** The live record of the running tools (s-prog-1); a backend that keeps none leaves it undefined. */
  readonly live?: TaskLive;
};

/** What every backend needs; a backend's own params extend this with its own knobs. */
export type StartTaskParams = {
  /** The task's directory, inside `root`. */
  cwd: string;
  /** The agent's home (`config.workspace.root`), passed at task start: the allow boundary of the task scope. */
  root: string;
  /**
   * The `ha_tasks` row this session runs (s-aud-2): the key of the task's own owner-words ring.
   * Absent (a fork, a test), the session has no ring and the quote block stays empty.
   */
  taskId?: string;
  objective: string;
  /**
   * The task's own objective when `objective` carries a resume recap instead (agent/recover.ts):
   * the recap holds the last tool call and result, which the reviewer (executor/pi.ts) never sees.
   */
  originalObjective?: string;
  constraints: string[];
  acceptance: string[];
  /** The model of this run (`pi --model`); absent, the backend's own default. The Claude kind takes none. */
  model?: string;
  /** The ambient environment; each backend decides what reaches its child. */
  env: Record<string, string | undefined>;
  /** The stored session a restart resumes. */
  resumeSessionId?: string;
  /** Called once when the child exists; recovery stores both numbers. */
  onSpawn?: (pid: number, pgid: number) => void;
  /** Defaults to 200. */
  maxTurns?: number;
  /** A counter resets in the next task and the ids would collide. */
  newRequestId?: () => string;
  /** The owner's home, where the key files live; the scope keeps them closed. */
  home?: string;
  /**
   * The shared skill library (agent/skill-loop.ts), inside `root`. Set, the pi backend loads only its
   * `skills/`; unset, nothing about the task changes.
   */
  skillRoot?: string;
  /** The agent's features directory (agent/features.ts), inside `root`: the brief names it. */
  featuresRoot?: string;
  /** Sorted names of owner-shared keys (k-secret-2) shown in the pi brief; never values. */
  sharedKeyNames?: string[];
};
