// The shared controller tools, installed by run.ts; tests replace the task controller and host actions.
import { defineTool, type ConversationId, type ToolExecutionApi, type ToolRegistration } from "@earendil-works/pi-durable";
import { arr, bool, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { Reminders } from "../reach/reminders";
import type { Routines } from "../reach/routines";
import type { Notification, StartedVia, TaskState } from "../types";
import type { Threads } from "../coordinator/threads";
import type { HeldCommands } from "./held-commands";
import { answerFact, cancelFact, startFact, steerFact, type CommandRef, type TurnApi, type Verb } from "./task-commands";
import type { Questions } from "./questions";
import { createWebTools } from "./web-tools";
import type { WebFetchOptions, WebSearchOptions } from "./web-options";
import { createHomeTools } from "./home-tools";
import type { MemoryActions } from "./memory";
import type { LibraryRecorder } from "./library-use";
import { createMemoryTools } from "./memory-tools";
import type { ModelChoice } from "./model-choice";
import { createModelTools, taskModelRefusal } from "./model-tools";
import { createProposalTool } from "./proposal-tools";
import type { ProposalHostDeps } from "./proposals";
import { createProviderTools, type ProviderHost } from "./provider-tools";
import { createReminderTools } from "./reminder-tools";
import { createRoutineTools } from "./routine-tools";
import { createRoleTools, type RoleActions } from "./role-tools";
import type { PendingRequest, TaskView } from "./task-view";
import { createWaitLinesTools } from "./wait-lines";

export type { PendingRequest, TaskView } from "./task-view";

export type StartResult =
  | { taskId: string; state: TaskState }
  | { refused: string };

/**
 * Who answered and what the host heard (i79): `via` is the channel the answer came on,
 * `heardText` the words of a spoken answer; the controller writes both on the request row.
 */
export type AnswerAudit = { via: "voice" | "page" | "telegram"; heardText?: string };

/** The tool call's own handle on Pi Durable: the launch creates the `ha.exec` task on it (m2-g). */
export type StartApi = Pick<ToolExecutionApi, "createTask">;

/**
 * The host side a voice tool may reach. `reset` is `conversation.reset`, wired after the
 * conversation is opened, so a test that builds the tools alone still passes (p-a). `memory` is
 * `agent/memory.ts` bound to `<personaDir>/memory` in main.ts, for the same reason (p-c).
 */
export type HostActions = {
  /** The executor question bridge (k-answer-1); text never reaches the approval path. */
  questions?: Pick<Questions, "answerText">;
  /**
   * Start a fresh context with nothing carried over: the owner asked for a new conversation. The id
   * is the call's own conversation (k-coord-1): a coordinator conversation or the old durable one.
   */
  reset?(conversationId: ConversationId): Promise<void>;
  /** The owner's notes: append after the secret scan, search, read one file. Never a file tool. */
  memory?: MemoryActions;
  /** k-libuse-1: the library use recorder the memory tools write to and `library_facts` reads; set by wiring/controller.ts. */
  library?: LibraryRecorder;
  /**
   * The reminders (`reach/reminders.ts`, p-e): plain rows the host's 30 s loop fires into the
   * notification path. Absent, the three reminder tools say so and nothing is kept.
   */
  reminders?: Reminders;
  /**
   * The routines (`reach/routines.ts`, s-routine-2): kept enabled after the owner's yes; Telegram
   * `/routines` can turn a row off. Absent, the three routine tools say so and nothing is kept.
   */
  routines?: Routines;
  /** The three model layers (s-tg-12): `set_task_model`, `set_voice_provider` and `start_task`'s `model`. */
  models?: ModelChoice;
  /**
   * The one writer of pi's provider file and the probe behind `provider_test` (k-provtools-1), set by
   * `wiring/channels.ts`. Absent, the five provider tools say so and nothing is written.
   */
  providers?: ProviderHost;
  /**
   * How a turn began, by the id of the conversation the call runs in (k-fork-1): the agent's own
   * turn's kind on its fork, else the channel of the owner turn (s-night-2). `start_task` records it.
   */
  startedVia?(conversationId: ConversationId): StartedVia;
  /**
   * The work directory of a conversation (k-rundir-2): a task started with no `cwd` runs there.
   * Absent, or the conversation unknown: `cwd` is passed only when the model gave one, as before.
   */
  workDir?(conversationId: ConversationId): string | undefined;
  roles?: RoleActions;
  /** Web search (s-web-1, k-webtools-1), bound in `wiring/tasks.ts` to the engines' keys. Absent, `web_search` says so. */
  webSearch?: (query: string, options?: WebSearchOptions) => Promise<string>;
  webFetch?: (url: string, options?: WebFetchOptions) => Promise<string>;
  runFeature?: (name: string, args: string[]) => Promise<string>;
  /**
   * The live persona directory (k-filler-1): `set_wait_lines` writes the agent's own wait lines to
   * `<personaDir>/wait-lines.md`. Absent, the tool says so and nothing is written.
   */
  waitLinesDir?: string;
  /** Held command guard (k-heldcmd-1): holds ambiguous cancel_task or steer_task calls behind numbered candidates. */
  held?: HeldCommands;
  /**
   * The conversation a call runs in, by its id (`coordinator/threads.ts`, built once in
   * `wiring/tasks.ts`): one of the four or a thread. Absent, every call is the old conversation's.
   */
  threads?: Pick<Threads, "convOf">;
  /** Durable cross-day proposal card store (`agent/proposals.ts`, k-proactive-1). */
  proposals?: ProposalHostDeps;
};

export type StartParams = {
  requestKey: string;
  /**
   * The directory the task runs in, inside the run directory (absolute, or relative to it); absent:
   * the conversation's work directory, or the run directory root when the host names none.
   */
  cwd?: string;
  objective: string;
  /** The short name the owner reads on cards and sheets (at most 30 characters, in the owner's language). */
  title?: string;
  constraints: string[];
  acceptance: string[];
  /** The task model this call asked for (checked against the allowlist); absent: the default. */
  model?: string;
  /** How the task began (s-night-2): the channel the owner asked on, or the host itself. */
  startedVia?: StartedVia;
  /** The call in a coordinator turn (k-cmd-1): the task records its `conv`; absent on the old path. */
  command?: CommandRef;
  /** Run inside an isolated staging git worktree or copy directory under `<runDir>/staging/<taskId>` (k-proactive-1). */
  isolated?: boolean;
};

/**
 * The task side of the voice tools. `agent/tasks.ts` implements this against SQLite in
 * m2-c; `mock-tasks.ts` implements it in memory for m1.
 */
export type TaskController = {
  /** `api` is the call's own: the background task is created on it, never on another call's. */
  start(params: StartParams, api?: StartApi): Promise<StartResult>;
  /** The focused task when `taskId` is omitted; `undefined` when no task has started. The SQLite
   * controller reads its row, so it answers a promise; the in-memory mock answers at once. */
  view(taskId?: string): TaskView | undefined | Promise<TaskView | undefined>;
  /** The approvals waiting for the owner, for the page's status view. */
  requests?(): PendingRequest[] | Promise<PendingRequest[]>;
  /** `requestKey` makes a repeated call return the first result; `command` gets the call's journal row (k-cmd-1). */
  steer(
    taskId: string,
    text: string,
    mode: "append" | "interrupt",
    expectedRevision: number,
    requestKey?: string,
    command?: CommandRef,
  ): Promise<"received" | "pending" | "conflict">;
  /**
   * `expectedRevision` is the revision the owner read: when it is given and the task moved since,
   * the cancel is refused as `stale` and nothing is written (s-tg-14). The voice tool passes none.
   */
  cancel(
    taskId: string,
    reason: string,
    expectedRevision?: number,
    command?: CommandRef,
  ): Promise<"cancel_requested" | "cancelled" | { refused: string }>;
  /** The journal row of a coordinator call refused before it reached the controller (k-cmd-1). */
  journalCommand?(command: CommandRef, verb: Verb, task: string | undefined, fact: string): Promise<void>;
  /**
   * `expectedDigest` is the digest of the action the owner was shown: i42 is closed, so an answer
   * without the shown digest does not exist. `audit` records who answered and what was heard.
   */
  answer(
    requestId: string,
    decision: "allow" | "deny",
    expectedRevision: number,
    expectedDigest: string,
    audit: AnswerAudit,
  ): Promise<"approved" | "denied" | "refused" | { rejected: "expired" | "stale" | "unknown" | "ambiguous" }>;
  artifact(
    taskId: string,
    artifactId: string,
  ): { url: string } | { rejected: string } | Promise<{ url: string } | { rejected: string }>;
  /** Write one notification and say it: the approval expiry timer speaks through it (m2-g). */
  notify?(taskId: string, kind: Notification["kind"], text: string): Promise<unknown>;
  /** The loop's announcement path, once its scheduler exists: the wiring order forces this (m2-g). */
  announceThrough?(announce: (notification: Notification) => void | Promise<unknown>): void;
  /**
   * Say one notification no task produced: a fired reminder (p-e) goes through the same hook
   * `notify` does, so it is announced and contacted exactly as a task's result is.
   */
  announce?(notification: Notification): void | Promise<unknown>;
};

const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });

/**
 * The tools of architecture section 6, plus `reset`. `request_key` combines the voice session
 * with the tool call id, so a repeated delivery of one call returns the first result.
 */
export function createTaskTools(
  controller: TaskController,
  sessionId: string,
  host: HostActions = {},
) {
  const requestKey = (callId: string) => `${sessionId}:${callId}`;
  /** The call as a command of a coordinator turn (k-cmd-1); undefined in the old conversation. */
  const commandOf = (api: ToolExecutionApi): CommandRef | undefined => {
    const conv = host.threads?.convOf(api.conversationId);
    // A boundary: a controller turn's runtime adds `asked`; pi's own harness gives none.
    const { asked } = api as TurnApi;
    return conv === undefined ? undefined : { conv, id: api.callId, ...(asked === undefined ? {} : { asked }) };
  };

  const startTask = defineTool({
    name: "start_task",
    description:
      "Start a background task: the executor works on it on this Mac in this conversation's work directory (workspace/, or the thread's own directory in a thread), or in `cwd`, a directory inside your run directory, with a shell and the skill library. Several tasks can run at once. Give the objective, constraints and acceptance checks in the owner's words. Also give a title: a short name of the task, at most 30 characters, written in the language the owner used for the request (a Chinese request gets a Chinese title, an English request an English title); the owner reads it on the task card and the Today sheet. Optionally name an allowed task model for this task only. The result says applied with the task id at once; the task's result comes back to this conversation as an event when it ends. A failed task may be started again; an earlier failure is never evidence about a new request.",
    parameters: obj({
      cwd: opt(str({ minLength: 1 })),
      objective: str({ minLength: 1 }),
      title: opt(str({ minLength: 1, maxLength: 30 })),
      constraints: arr(str({ minLength: 1 })),
      acceptance: arr(str({ minLength: 1 })),
      model: opt(str({ minLength: 1 })),
      isolated: opt(bool({ description: "Run inside an isolated staging worktree or directory so changes do not touch the live checkout until proposed and approved." })),
    }),
    // A rerun after a restart finds the same request_key and returns the first result.
    replay: "safe",
    execute: async (args, api) => {
      const command = commandOf(api);
      const cwd = args.cwd ?? host.workDir?.(api.conversationId);
      // The host checks the model against the allowlist; the model is told the list when it is off it.
      const refusal = args.model === undefined ? undefined : taskModelRefusal(host.models, args.model);
      if (refusal !== undefined) {
        const fact = startFact({ refused: refusal });
        if (command !== undefined) await controller.journalCommand?.(command, "start", undefined, fact);
        return text(fact);
      }
      const result = await controller.start(
        {
          requestKey: requestKey(api.callId),
          // An explicit `cwd` wins; with none, the host's work directory for this conversation (k-rundir-2).
          ...(cwd === undefined ? {} : { cwd }),
          objective: args.objective,
          ...(args.title === undefined ? {} : { title: args.title }),
          constraints: args.constraints,
          acceptance: args.acceptance,
          ...(args.model === undefined ? {} : { model: args.model }),
          // The owner asked in this turn; its channel is the host's fact, never the model's (s-night-2).
          startedVia: host.startedVia?.(api.conversationId) ?? "voice",
          ...(command === undefined ? {} : { command }),
          ...(args.isolated === undefined ? {} : { isolated: args.isolated }),
        },
        api,
      );
      return text(startFact(result, args.title));
    },
  });

  const getTaskStatus = defineTool({
    name: "get_task_status",
    description:
      "Get what a task is doing now — the same data as the owner's task card: title, state, elapsed minutes, the reported stage with its n/total, the running tool's class and minutes, the last output line, the minutes without output and the revision. Omit task_id for the task in focus.",
    parameters: obj({ task_id: opt(str({ minLength: 1 })) }),
    replay: "safe",
    execute: async (args) => {
      const view = await controller.view(args.task_id);
      if (view === undefined) {
        return text(args.task_id === undefined ? "No task has started yet." : `Unknown task ${args.task_id}.`);
      }
      // The revision and the digest are what a voice or page answer must pass back for this request.
      // Every progress line is the card's own data, computed by code; the model only phrases it.
      const progress = view.progress;
      return text(
        [
          `task ${view.taskId}: ${view.state}, revision ${view.revision}.`,
          ...(progress === undefined
            ? []
            : [
                `Title: ${progress.title}`,
                ...(progress.elapsedMin === undefined ? [] : [`Elapsed: ${progress.elapsedMin} min`]),
                ...(progress.stage === undefined ? [] : [`Stage: ${progress.stage}`]),
                ...(progress.tool === undefined
                  ? []
                  : [`Tool: ${progress.tool.toolClass}, ${progress.tool.min} min`]),
                ...(progress.line === undefined ? [] : [`Last output: ${progress.line}`]),
                ...(progress.silentMin === undefined ? [] : [`No new output: ${progress.silentMin} min`]),
              ]),
          ...(view.requestId === undefined
            ? []
            : [`Pending approval: request_id=${view.requestId}, digest=${view.digest ?? ""}.`]),
        ].join("\n"),
      );
    },
  });

  const steerTask = defineTool({
    name: "steer_task",
    description:
      "Steer a running task: append adds the instruction after the current step; interrupt stops the current step first. The result says accepted at once; the task table shows when the executor applied it. A task that ended or whose revision changed is refused and nothing is sent. With two or more active tasks, a call that the owner's words asked for is held and refused with numbered candidates, unless the owner replied on Telegram to that task's message.",
    parameters: obj({
      task_id: str({ minLength: 1 }),
      instruction: str({ minLength: 1 }),
      mode: oneOf(["append", "interrupt"]),
      expected_revision: int({ minimum: 0 }),
    }),
    execute: async (args, api) => {
      const command = commandOf(api);
      if (command !== undefined) {
        const held = await host.held?.hold(command, "steer", args.task_id, {
          instruction: args.instruction,
          mode: args.mode,
        });
        if (held !== undefined) return text(held);
      }
      // The call's request key: a rerun of the same call stores one steer row (k-cmd-1).
      const result = await controller.steer(
        args.task_id,
        args.instruction,
        args.mode,
        args.expected_revision,
        requestKey(api.callId),
        command,
      );
      return text(steerFact(args.task_id, result));
    },
  });

  const cancelTask = defineTool({
    name: "cancel_task",
    description:
      "Ask a task to stop. The result says accepted at once; the final state is reported after the executor confirms. With two or more active tasks, a call that the owner's words asked for is held and refused with numbered candidates, unless the owner replied on Telegram to that task's message.",
    parameters: obj({
      task_id: str({ minLength: 1 }),
      reason: str({ minLength: 1 }),
    }),
    execute: async (args, api) => {
      const command = commandOf(api);
      if (command !== undefined) {
        const held = await host.held?.hold(command, "cancel", args.task_id, { reason: args.reason });
        if (held !== undefined) return text(held);
      }
      const result = await controller.cancel(args.task_id, args.reason, undefined, command);
      return text(cancelFact(args.task_id, result));
    },
  });

  const answerTask = defineTool({
    name: "answer_task",
    description: "Give the owner's answer to the question a task is waiting on, in the owner's words. The result says applied at once. An approval is not a question: only the owner's tap answers it, and this tool refuses it.",
    parameters: obj({ task_id: str({ minLength: 1 }), text: str({ minLength: 1 }) }),
    execute: async (args, api) => {
      const command = commandOf(api);
      const result = await host.questions?.answerText(args.task_id, args.text, command?.conv ?? "voice", command)
        ?? { rejected: "none" as const };
      const fact = answerFact(args.task_id, result);
      if (host.questions === undefined && command !== undefined)
        await controller.journalCommand?.(command, "answer", args.task_id, fact);
      return text(fact);
    },
  });

  const openArtifact = defineTool({
    name: "open_artifact",
    description: "Open a registered preview or diff for a task on the page.",
    parameters: obj({
      task_id: str({ minLength: 1 }),
      artifact_id: str({ minLength: 1 }),
    }),
    replay: "safe",
    execute: async (args) => {
      const result = await controller.artifact(args.task_id, args.artifact_id);
      if ("rejected" in result) return text(`artifact ${args.artifact_id}: rejected: ${result.rejected}.`);
      return text(`artifact ${args.artifact_id}: ${result.url}`);
    },
  });

  const reset = defineTool({
    name: "reset",
    description:
      "Start a fresh conversation when the owner asks for one: the history is dropped and nothing is carried over. No arguments.",
    parameters: obj({}),
    execute: async (_args, api) => {
      const start = host.reset;
      if (start === undefined) return text("A fresh conversation is not available here.");
      await start(api.conversationId);
      return text("Starting a fresh conversation.");
    },
  });

  const chooseTask = defineTool({
    name: "choose_task",
    description:
      "Choose one candidate of the command held in this conversation, by the number that the held result of cancel_task or steer_task gave it. A number counts only from an owner message after the one that held the command. The result names the task and what will run on it; nothing runs until confirm_task.",
    parameters: obj({ number: int({ minimum: 1 }) }),
    execute: async (args, api) => {
      const command = commandOf(api);
      if (command === undefined || host.held === undefined) {
        return text("refused: no command is held in this conversation.");
      }
      return text(await host.held.choose(command, args.number));
    },
  });

  const confirmTask = defineTool({
    name: "confirm_task",
    description:
      "Settle the candidate chosen with choose_task in this conversation: true runs the held command on that task and returns its receipt; false drops the choice, runs nothing and returns the candidates. It counts only from an owner message after the one with the number.",
    parameters: obj({ confirm: bool() }),
    execute: async (args, api) => {
      const command = commandOf(api);
      if (command === undefined || host.held === undefined) {
        return text("refused: no choice waits for confirmation in this conversation.");
      }
      const outcome = await host.held.confirm(command, args.confirm);
      if ("fact" in outcome) return text(outcome.fact);
      const { run } = outcome;
      if (run.verb === "cancel") {
        return text(cancelFact(run.task, await controller.cancel(run.task, run.args.reason, undefined, command)));
      }
      return text(
        steerFact(
          run.task,
          await controller.steer(run.task, run.args.instruction, run.args.mode, run.revision, requestKey(api.callId), command),
        ),
      );
    },
  });

  return [
    startTask,
    getTaskStatus,
    steerTask,
    cancelTask,
    openArtifact,
    answerTask,
    reset,
    chooseTask,
    confirmTask,
    ...createMemoryTools(() => host.memory, () => host.library),
    ...createReminderTools(() => host.reminders, (id) => host.threads?.convOf(id)),
    ...createRoutineTools(() => host.routines, (id) => host.threads?.convOf(id)),
    ...createWebTools(() => host.webSearch, () => host.webFetch),
    ...createHomeTools(),
    ...createWaitLinesTools(() => host.waitLinesDir),
    ...createModelTools(() => host.models),
    ...createRoleTools(() => host.roles),
    ...createProviderTools(() => host.providers),
    createProposalTool(() => host.proposals, (id) => host.threads?.convOf(id)),
  ] as const satisfies readonly ToolRegistration[];
}
