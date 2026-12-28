// The owner's commands (s-tg-5, docs/telegram-design.md feature 4 and "Status the owner sees"):
// `/status`, `/tasks`, `/approvals`, `/stop`, `/context` and `/help`, answered by code and never by
// the model. Every number, date and time here comes from an input — the history read, the
// controller, the presence reading, the quiet-hours end — so a command costs nothing and reads the
// same twice (no spend is counted or shown; each task's own cost stays on its card).
//
// A command never answers an approval: it only re-sends a pending request's buttons, and the tap
// is checked against the request row on the server (s-tg-3), so a re-sent keyboard approves
// nothing on its own. There is no /approve, /deny or /allow (design: "Rules that do not change").
//
// A command sent in a private-chat topic is answered in that topic, and `/stop` and `/new` act on the
// topic's thread (k-tgtopic-1); the other commands do what they do anywhere.
//
// Caller: `channels/telegram/telegram-chat.ts` routes a message whose `parseCommand` is defined here, at once
// and outside its serial queue.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homeDir } from "../../config/store";
import type { History, HistoryTask } from "../../agent/history";
import { TERMINAL_STATES } from "../../agent/task-model";
import type { TaskController } from "../../agent/tools";
import type { Lang } from "../../voice/host-lines";
import type { SendTopic, Telegram } from "./telegram";
import type { Conv } from "../../coordinator/journal";
import { approvalKeyboard, approvalTelegramText } from "./telegram-approval";
import { cardText } from "./telegram-cards";
import { CONTEXT_LINES, contextText, type ContextReading } from "./telegram-context";
import { COMMAND_LINES } from "./telegram-lines";
import { approvalEntities, statusEntities } from "./telegram-card-entities";
import { statusKeyboard } from "./telegram-command-buttons";
import type { MessageEntity } from "grammy/types";
import type { CanaryState } from "../../ops/canary-state";
import type { VerifyStateLine } from "../../verify/run";

/**
 * The command a text names: its first character must be "/", and the first word is answered
 * lowercased without a "@botname" suffix ("/Status@jarvis_bot now" is "status"). Anything else is
 * undefined, so a plain text stays a conversation turn.
 */
export function parseCommand(text: string): string | undefined {
  if (!text.startsWith("/")) return undefined;
  const word = text.slice(1).split(/\s/)[0] ?? "";
  return (word.split("@")[0] ?? "").toLowerCase();
}

/**
 * The command a text names and its argument: the first word, as `parseCommand` reads it, and the
 * rest of the line. `undefined` for a text that names no command.
 */
export function parseCommandCall(text: string): { name: string; arg: string } | undefined {
  const name = parseCommand(text);
  if (name === undefined) return undefined;
  return { name, arg: text.slice(1).split(/\s+/).slice(1).join(" ") };
}

/** A task title's one-line cut: 60 characters, the same in both texts. */
const TITLE_MAX = 60;
const cut = (title: string): string => title.slice(0, TITLE_MAX);

/** One instant as "HH:MM" in the owner's zone; the time of the day, never a browser's. */
export const hhmm = (atMs: number, timeZone: string): string =>
  new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hourCycle: "h23",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(atMs));

const isTerminal = (task: HistoryTask): boolean =>
  (TERMINAL_STATES as readonly string[]).includes(task.status);

/** `/status`: the running tasks — every living one shown as its card text (s-prog-4) — the
 * pending approvals, the active models, the page and quiet hours. Every field is the caller's;
 * this function only shapes the lines. */
export function statusText(
  input: {
    tasks: HistoryTask[];
    /** The instant a living task's elapsed minutes come from; one clock read per answer. */
    nowMs: number;
    pending: number;
    pageVisible: boolean;
    /** "HH:MM" the quiet window ends at; undefined outside it. */
    quietUntil?: string;
    /** The active model of each layer (s-tg-12): voice pair, controller, task. */
    models?: { voice: string; controller: string; task: string };
    canary?: CanaryState;
    /** One line per verify case file (s-verify-1), next to the canary line. */
    verify?: VerifyStateLine[];
  },
  language: Lang,
): string {
  const count = (state: string): number =>
    input.tasks.filter((task) => task.status === state).length;
  const lines = COMMAND_LINES[language];
  const text = [
    lines.statusHeader,
    lines.statusTasks(count("running"), count("waiting_user")),
    ...input.tasks
      .filter((task) => !isTerminal(task))
      // A living task's line is its card text (s-prog-4), the same block the card shows: state
      // word and elapsed minutes, title, stage, tool class verb, quoted last output line and the
      // silence line — so no task id and no raw tool name ever reaches the owner.
      .map((task) => cardText(task, input.nowMs, language)),
    `${lines.statusApprovals(input.pending)}${input.pending > 0 ? " -> /approvals" : ""}`,
    ...(input.models === undefined
      ? []
      : [lines.statusModels(input.models.voice, input.models.controller, input.models.task)]),
    ...(input.canary === undefined ? [] : [lines.statusCanary(input.canary.ok, new Date(input.canary.at).toISOString(), input.canary.reason)]),
    ...(input.verify === undefined ? [] : input.verify.map((state) => lines.statusVerify(state.name, state.status))),
    lines.statusPage(input.pageVisible),
    lines.statusQuiet(input.quietUntil),
  ];
  return text.join("\n");
}

/** One task's `/tasks` entry: a living task's entry is its card text (s-prog-4), the same block
 * the card shows; a finished row keeps its time, state, title and duration-and-cost tail. */
export function taskEntry(task: HistoryTask, nowMs: number, timeZone: string, language: Lang): string {
  if (!isTerminal(task)) return cardText(task, nowMs, language);
  const extras: string[] = [];
  if (task.durationMs !== null) extras.push(`${Math.round(task.durationMs / 60_000)} min`);
  if (task.costUsd !== null) extras.push(`$${task.costUsd.toFixed(2)}`);
  const tail = extras.length === 0 ? "" : ` (${extras.join(", ")})`;
  return `${hhmm(task.startedAt, timeZone)} ${task.status} ${cut(task.title)}${tail}`;
}

/** `/tasks`: today's ten newest tasks, one entry each, in the owner's zone. */
export function tasksText(tasks: HistoryTask[], nowMs: number, timeZone: string, language: Lang): string {
  if (tasks.length === 0) return COMMAND_LINES[language].tasksEmpty;
  return [...tasks]
    .sort((left, right) => right.startedAt - left.startedAt)
    .slice(0, 10)
    .map((task) => taskEntry(task, nowMs, timeZone, language))
    .join("\n");
}

/** The phone's command menu always uses English descriptions (s-i18n-tg), regardless of the
 * owner's configured language. */
export const COMMAND_MENU: { command: string; description: string }[] = [
  { command: "status", description: "Tasks and approvals now" },
  { command: "tasks", description: "Today's tasks" },
  { command: "verdicts", description: "What the gate allowed or asked (default: newest)" },
  { command: "approvals", description: "Pending approvals again" },
  { command: "routines", description: "List routines; turn one off or on by its button" },
  { command: "stop", description: "Stop the current reply" },
  { command: "new", description: "New conversation, tasks keep running" },
  { command: "compact", description: "Compact the context" },
  { command: "model", description: "Show or switch models" },
  { command: "context", description: "Context use, capacity and prompt parts" },
  { command: "web", description: "Single-use mobile link to the web chat" },
  { command: "voicereply", description: "How a voice note is answered" },
  { command: "help", description: "Help" },
];

/** The command list the `/help` answer shows, in the language of the rest of the answer. */
export const HELP_COMMANDS: Record<Lang, { command: string; description: string }[]> = {
  zh: [
    { command: "status", description: "现在的任务和审批" },
    { command: "tasks", description: "今天的任务" },
    { command: "verdicts", description: "查看审批记录（默认最近的任务）" },
    { command: "approvals", description: "重发待审批" },
    { command: "routines", description: "查看例程（按钮可停用或启用）" },
    { command: "stop", description: "停止当前回复" },
    { command: "new", description: "新对话（任务继续）" },
    { command: "compact", description: "压缩上下文" },
    { command: "model", description: "查看或切换模型" },
    { command: "context", description: "当前对话的上下文用量、容量和拼接组成" },
    { command: "web", description: "生成一次性手机网页直达链接" },
    { command: "voicereply", description: "语音消息的回复方式" },
    { command: "help", description: "帮助" },
  ],
  en: COMMAND_MENU,
};

/** The commands, then how to talk: a voice note or a text, and approvals by their buttons. */
export function helpText(language: Lang): string {
  const commands = HELP_COMMANDS[language]
    .map((entry) => `/${entry.command} ${entry.description}`)
    .join("\n");
  return `${commands}\n\n${COMMAND_LINES[language].helpFooter}`;
}

/** A command's answer: its text, with an optional reply markup. */
export type CommandAnswer =
  | string
  | { text: string; replyMarkup?: object; disableLinkPreview?: boolean; journalText?: string | null };

export type TelegramCommandsDeps = {
  telegram: Telegram;
  /** The pending approvals: re-sent with their own keyboards, bound to their request rows. */
  controller: Pick<TaskController, "requests">;
  /** Today's rows (`readHistory`): the task list and the counts come from here. */
  history(nowMs: number): Promise<History>;
  /** The active models for /status (s-tg-12); absent, the line is left out. */
  models?(): { voice: string; controller: string; task: string };
  canary?(): CanaryState | undefined;
  /** The verify case files (s-verify-1), one `/status` line each. */
  verify?(): VerifyStateLine[] | undefined;
  pageVisible(): boolean;
  /** `quietEnd(now, config.quietHours)`: when the quiet window ends, undefined outside it. */
  quietUntil(nowMs: number): number | undefined;
  /** The conversation's in-flight turn, aborted: true when one was stopped. */
  stopReply(conv: Conv): Promise<boolean>;
  now(): number;
  /** `config.quietHours.timeZone`: every time in the answers is formatted there. */
  timeZone: string;
  /** The language of the fixed lines: the owner's configured language (s-i18n-tg). */
  language(): Lang;
  /** The /context reading of a conversation (k-ctxview-1); absent, /context answers as /help does. */
  context?(conv: Conv): Promise<ContextReading>;
  /** A thread's name (`threads.nameOf`, k-spaceid-1), which /context shows; undefined for a fixed conversation. */
  nameOf(conv: Conv): string | undefined;
  /** More commands by name (s-tg-11 on); looked up before the help fallback. `conv` is the conversation the command was sent in. */
  extra?: Record<string, (arg: string | undefined, conv: Conv) => CommandAnswer | Promise<CommandAnswer>>;
  /** `/status` carries its entities and its Refresh/Tasks/Approvals row (k-tg-cards-1); the channel sets it. */
  statusControls?: boolean;
  onStage?(stage: string, fields?: Record<string, unknown>): void;
};

export type TelegramCommands = {
  /** One command answered, threaded on the owner's message, in its conversation and topic (main when absent). Never queued behind a turn. */
  run(command: string, messageId: number, arg?: string, at?: { conv: Conv; topic?: SendTopic }): Promise<void>;
  /** The `/status` text now and its pending approval count; the `cmd:status` Refresh reads the same (k-tg-cards-1). */
  status(): Promise<{ text: string; pending: number }>;
};

export function createTelegramCommands(deps: TelegramCommandsDeps): TelegramCommands {
  const { telegram } = deps;
  const lines = () => COMMAND_LINES[deps.language()];

  async function status(): Promise<{ text: string; pending: number }> {
    const now = deps.now();
    const history = await deps.history(now);
    const quietUntil = deps.quietUntil(now);
    const pending = (await deps.controller.requests?.())?.length ?? 0;
    const text = statusText(
      {
        tasks: history.tasks,
        nowMs: now,
        pending,
        pageVisible: deps.pageVisible(),
        canary: deps.canary?.(),
        verify: deps.verify?.(),
        ...(deps.models === undefined ? {} : { models: deps.models() }),
        ...(quietUntil === undefined ? {} : { quietUntil: hhmm(quietUntil, deps.timeZone) }),
      },
      deps.language(),
    );
    return { text, pending };
  }

  async function run(command: string, messageId: number, arg?: string, at: { conv: Conv; topic?: SendTopic } = { conv: "telegram" }): Promise<void> {
    /** One answer sent threaded on the owner's message, in its topic; a failed send is one stage line. */
    const send = async (
      command: string,
      text: string,
      messageId: number,
      replyMarkup?: object,
      task?: string,
      extraOpts?: { disableLinkPreview?: boolean; journalText?: string | null; entities?: MessageEntity[] },
    ): Promise<void> => {
      const result = await telegram.send(
        text,
        {
          replyTo: messageId,
          source: "commands",
          ...(at.topic === undefined ? {} : { topic: at.topic }),
          ...(replyMarkup === undefined ? {} : { replyMarkup }),
          ...(task === undefined ? {} : { task }),
          ...(extraOpts?.disableLinkPreview ? { disableLinkPreview: true } : {}),
          ...(extraOpts?.journalText === undefined ? {} : { journalText: extraOpts.journalText }),
          ...(extraOpts?.entities === undefined ? {} : { entities: extraOpts.entities }),
        },
      );
      if (!result.ok) deps.onStage?.("telegram_command_failed", { command, reason: result.reason });
    };

    if (command === "status") {
      const answer = await status();
      if (deps.statusControls !== true) await send(command, answer.text, messageId);
      else {
        await send(command, answer.text, messageId, statusKeyboard(deps.language(), answer.pending), undefined, {
          entities: statusEntities(answer.text),
        });
      }
      return;
    }
    if (command === "approvals") {
      const requests = (await deps.controller.requests?.()) ?? [];
      if (requests.length === 0) {
        await send(command, lines().noPending, messageId);
        return;
      }
      for (const request of requests) {
        // Without room for a callback_data the old voice-note text goes and no button does (as
        // `channels/telegram/telegram-escalate.ts` sends it); the tap is checked on the server either way.
        const text = approvalTelegramText({ taskId: request.taskId, prompt: request.prompt }, deps.language());
        await send(command, text, messageId, approvalKeyboard(request, deps.language()), request.taskId, {
          entities: approvalEntities(text),
        });
      }
      return;
    }
    if (command === "stop") {
      const stopped = await deps.stopReply(at.conv);
      await send(command, stopped ? lines().stopped : lines().nothingToStop, messageId);
      return;
    }
    if (command === "context" && deps.context !== undefined) {
      const [sub, kind] = (arg ?? "").split(" ");
      if (sub !== "prompt") {
        const reading = await deps.context(at.conv);
        await send(command, contextText({
          name: deps.nameOf(at.conv),
          use: reading.use,
          time: reading.use === undefined ? undefined : hhmm(reading.use.at, deps.timeZone),
          history: reading.history,
        }, deps.language()), messageId);
        return;
      }
      // The record of this conversation's own turns, or a named kind; a kind is matched against the
      // directory and never read as a path. A thread's name holds no "/" (`coordinator/threads.ts:32-39`).
      const dir = join(homeDir(), "prompts");
      const kinds = existsSync(dir) ? readdirSync(dir).flatMap((name) =>
        /^latest-([a-z][a-z0-9-]*)\.md$/.exec(name)?.[1] ?? [],
      ).sort() : [];
      const name = kind === undefined || kind === "" ? `latest-controller-${at.conv}.md` : kinds.includes(kind) ? `latest-${kind}.md` : undefined;
      if (name === undefined) {
        await send(command, CONTEXT_LINES[deps.language()].unknownKind(kinds.join(", ")), messageId);
        return;
      }
      if (!existsSync(join(dir, name))) {
        await send(command, CONTEXT_LINES[deps.language()].noRecord, messageId);
        return;
      }
      const result = await telegram.sendFile("document", {
        name, bytes: readFileSync(join(dir, name)), type: "text/markdown",
      }, { replyTo: messageId, source: "commands", ...(at.topic === undefined ? {} : { topic: at.topic }) });
      if (!result.ok) deps.onStage?.("telegram_command_failed", { command, reason: result.reason });
      return;
    }
    const extra = deps.extra?.[command];
    if (extra !== undefined) {
      const answer = await extra(arg, at.conv);
      if (typeof answer === "string") await send(command, answer, messageId);
      else await send(command, answer.text, messageId, answer.replyMarkup, undefined, answer);
      return;
    }
    // /help, /start and every other command: the commands and how to talk.
    await send(command, helpText(deps.language()), messageId);
  }

  return { run, status };
}
