// `/tasks` buttons, wired by telegram-channel.ts. Cancel binds to the executor task's revision.
// A live task card carries Detail and Cancel (`cardMarkup`), and a detail carries Refresh, which
// edits that detail in place with fresh rows (k-tg-cards-1). Seams a test replaces: the api, the
// database, the controller, the clock and the env secret values.

import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { detailText, readTaskDetail } from "./telegram-task-detail";
import type { History, HistoryTask } from "../../agent/history";
import { TERMINAL_STATES } from "../../agent/task-model";
import type { TaskController } from "../../agent/tools";
import type { Lang } from "../../voice/host-lines";
import { taskEntry } from "./telegram-commands";
import type { SendTopic, Telegram } from "./telegram";
import type { ApiResult, createTelegramApi } from "./telegram-api";
import { COMMAND_LINES, TASK_LINES } from "./telegram-lines";
import { CARD_UI_LINES } from "./telegram-card-lines";
import { detailEntities } from "./telegram-card-entities";
import { editFormatted } from "./telegram-edit";
import type { TgCallback } from "./telegram-poll";

/** Telegram's own `callback_data` limit, in UTF-8 bytes. */
const CALLBACK_LIMIT_BYTES = 64;

/** The tasks one list shows; the same ten the `/tasks` text shows. */
const LIST_LIMIT = 10;

const utf8Bytes = (value: string): number => new TextEncoder().encode(value).length;

/** Callback data is bounded in UTF-8 bytes, as Telegram requires. */
export function taskCallback(kind: "d" | "r", taskId: string): string | undefined;
export function taskCallback(kind: "c", taskId: string, revision: number): string | undefined;
export function taskCallback(
  kind: "d" | "r" | "c",
  taskId: string,
  revision?: number,
): string | undefined {
  const data = kind === "c" ? `tk:c:${taskId}:${revision}` : `tk:${kind}:${taskId}`;
  return utf8Bytes(data) <= CALLBACK_LIMIT_BYTES ? data : undefined;
}

/** Split cancel from the right, as the approval callback parser does. */
export function parseTaskCallback(
  data: string,
): { kind: "d"; taskId: string } | { kind: "r"; taskId: string } | { kind: "c"; taskId: string; revision: number } | undefined {
  const parts = data.split(":");
  if (parts.length < 3 || parts[0] !== "tk") return undefined;
  const kind = parts[1];
  if (kind === "d" || kind === "r") {
    const taskId = parts.slice(2).join(":");
    return taskId === "" ? undefined : { kind, taskId };
  }
  if (kind === "c") {
    if (parts.length < 4) return undefined;
    const revision = parts.at(-1)!;
    const taskId = parts.slice(2, -1).join(":");
    if (!/^\d+$/.test(revision) || taskId === "") return undefined;
    return { kind: "c", taskId, revision: Number(revision) };
  }
  return undefined;
}

/** The list the `/tasks` text and the keyboard show: the newest tasks first, ten at most. */
const listedTasks = (tasks: HistoryTask[]): HistoryTask[] =>
  [...tasks].sort((left, right) => right.startedAt - left.startedAt).slice(0, LIST_LIMIT);

/** The numbered list and its matching keyboard rows. */
export function tasksAnswer(
  tasks: HistoryTask[],
  revisions: Map<string, number>,
  nowMs: number,
  timeZone: string,
  language: Lang,
): { text: string; replyMarkup: object } {
  const listed = listedTasks(tasks);
  // One numbered entry per task — a living task's entry is its multi-line card text (s-prog-4),
  // the number on its first line — so each number names the task its buttons show.
  const text =
    listed.length === 0
      ? COMMAND_LINES[language].tasksEmpty
      : listed
          .map((task, index) => `${index + 1}. ${taskEntry(task, nowMs, timeZone, language)}`)
          .join("\n");
  const rows = listed
    .map((task, index) => {
      const buttons: { text: string; callback_data: string }[] = [];
      const detail = taskCallback("d", task.id);
      if (detail !== undefined) buttons.push({ text: `${index + 1} ${TASK_LINES[language].detail}`, callback_data: detail });
      const revision = revisions.get(task.id);
      if (revision !== undefined) {
        const cancel = taskCallback("c", task.id, revision);
        if (cancel !== undefined) {
          buttons.push({ text: `${index + 1} ${TASK_LINES[language].cancel}`, callback_data: cancel });
        }
      }
      return buttons;
    })
    .filter((row) => row.length > 0);
  return { text, replyMarkup: { inline_keyboard: rows } };
}

export type TaskButtonsDeps = {
  api: Pick<ReturnType<typeof createTelegramApi>, "call">;
  telegram: Telegram;
  database: SqliteDatabase;
  controller: Pick<TaskController, "view" | "cancel">;
  /** Today's rows; the same read the cards and the `/tasks` text use. */
  history(nowMs: number): Promise<History>;
  /** The live topic of the task's thread (`topics.ofTask`, k-tgtopic-1): a detail or a cancel line goes there. Absent, to main. */
  topic?(taskId: string): Promise<SendTopic | undefined>;
  now(): number;
  /** `config.quietHours.timeZone`: every time in the answer is formatted there. */
  timeZone: string;
  /** The language of the fixed lines: the owner's configured language (s-i18n-tg). */
  language(): Lang;
  /** The env secret values a detail's tool lines are scrubbed of (K12, k-tg-cards-1); none when absent. */
  envValues?: () => readonly string[];
  onStage?(stage: string, fields?: Record<string, unknown>): void;
};

export type TaskButtons = {
  /** The `/tasks` answer: the list with its keyboard. */
  show(): Promise<{ text: string; replyMarkup: object }>;
  /** One tap on one of the buttons. */
  onCallback(cb: TgCallback): Promise<void>;
  /** A live card's [Detail, Cancel?] row; `{ inline_keyboard: [] }` once the task is over, which strips them. */
  cardMarkup(task: HistoryTask): Promise<object | undefined>;
};

export function createTaskButtons(deps: TaskButtonsDeps): TaskButtons {
  const { api, controller, telegram } = deps;
  /** The task ids a tap is being handled for: a second tap in that window says expired. */
  const answering = new Set<string>();

  const answerQuery = (id: string, text: string): Promise<ApiResult<unknown>> =>
    api.call("answerCallbackQuery", { callback_query_id: id, text });

  /** The revision of a task that can still be cancelled; undefined when it is over. */
  const cancellable = async (taskId: string): Promise<number | undefined> => {
    const view = await controller.view(taskId);
    if (view === undefined) return undefined;
    if (TERMINAL_STATES.includes(view.state) || view.state === "cancel_requested") return undefined;
    return view.revision;
  };

  /** The Cancel button bound to the task's current revision, when it can still be cancelled. */
  const cancelButton = async (taskId: string): Promise<{ text: string; callback_data: string }[]> => {
    const revision = await cancellable(taskId);
    const data = revision === undefined ? undefined : taskCallback("c", taskId, revision);
    return data === undefined ? [] : [{ text: TASK_LINES[deps.language()].cancel, callback_data: data }];
  };

  /** A detail's [Refresh, Cancel?] row. */
  const detailMarkup = async (taskId: string): Promise<object> => {
    const refresh = taskCallback("r", taskId);
    const row = [
      ...(refresh === undefined ? [] : [{ text: CARD_UI_LINES[deps.language()].refresh, callback_data: refresh }]),
      ...(await cancelButton(taskId)),
    ];
    return { inline_keyboard: row.length === 0 ? [] : [row] };
  };

  const cardMarkup = async (task: HistoryTask): Promise<object | undefined> => {
    if (TERMINAL_STATES.some((state) => state === task.status)) return { inline_keyboard: [] };
    const detail = taskCallback("d", task.id);
    const row = [
      ...(detail === undefined ? [] : [{ text: TASK_LINES[deps.language()].detail, callback_data: detail }]),
      ...(await cancelButton(task.id)),
    ];
    return row.length === 0 ? undefined : { inline_keyboard: [row] };
  };

  /** The detail's text and entities, from fresh rows; undefined for a task that is gone. */
  const detailOf = async (taskId: string, language: Lang) => {
    const detail = await readTaskDetail(deps.database, taskId, {
      envValues: deps.envValues ?? (() => []),
      now: () => deps.now(),
    });
    if (detail === undefined) return undefined;
    const text = detailText(detail, deps.now(), deps.timeZone, language);
    return { text, entities: detailEntities(text) };
  };

  async function show(): Promise<{ text: string; replyMarkup: object }> {
    // One clock read for the list: the history and the living cards' minutes are the same moment.
    const now = deps.now();
    const history = await deps.history(now);
    const revisions = new Map<string, number>();
    for (const task of listedTasks(history.tasks)) {
      if (TERMINAL_STATES.some((state) => state === task.status) || task.status === "cancel_requested") continue;
      const revision = await cancellable(task.id);
      if (revision !== undefined) revisions.set(task.id, revision);
    }
    return tasksAnswer(history.tasks, revisions, now, deps.timeZone, deps.language());
  }

  async function onCallback(cb: TgCallback): Promise<void> {
    const language = deps.language();
    const parsed = parseTaskCallback(cb.data);
    if (parsed === undefined) {
      await answerQuery(cb.id, TASK_LINES[language].expired);
      return;
    }
    if (parsed.kind === "r") {
      // In place on the tapped detail: the same message shows the fresh rows and a fresh Cancel revision.
      const fresh = await detailOf(parsed.taskId, language);
      if (fresh === undefined) {
        await answerQuery(cb.id, TASK_LINES[language].expired);
        return;
      }
      const result = await editFormatted(api, {
        chat_id: cb.chatId, message_id: cb.messageId, text: fresh.text, reply_markup: await detailMarkup(parsed.taskId),
      }, fresh.entities, deps.onStage);
      if (!result.ok) deps.onStage?.("telegram_task_refresh_failed", { task: parsed.taskId, reason: result.reason });
      const ui = CARD_UI_LINES[language];
      await answerQuery(cb.id, !result.ok ? TASK_LINES[language].expired : result.unchanged ? ui.unchanged : ui.updated);
      return;
    }
    if (parsed.kind === "d") {
      const fresh = await detailOf(parsed.taskId, language);
      if (fresh === undefined) {
        await answerQuery(cb.id, TASK_LINES[language].expired);
        return;
      }
      const replyMarkup = await detailMarkup(parsed.taskId);
      const topic = await deps.topic?.(parsed.taskId);
      await telegram.send(fresh.text, {
        entities: fresh.entities,
        // The reply names a message in the topic it was tapped in: a send to another topic carries none
        // (k-threadtext-1), so the line lands where `deps.topic` says and nowhere else.
        ...(topic?.id === cb.topic ? { replyTo: cb.messageId } : {}),
        source: "task_buttons",
        task: parsed.taskId,
        replyMarkup,
        ...(topic === undefined ? {} : { topic }),
      });
      await answerQuery(cb.id, "");
      return;
    }

    // Claim across awaits; the transaction checks the button's revision.
    const { taskId, revision } = parsed;
    if (answering.has(taskId)) {
      await answerQuery(cb.id, TASK_LINES[language].expired);
      return;
    }
    answering.add(taskId);
    try {
      const result = await controller.cancel(taskId, "owner tapped Cancel on Telegram", revision);
      if (typeof result !== "string") {
        deps.onStage?.("telegram_task_cancel", { task: taskId, outcome: "expired" });
        await answerQuery(cb.id, TASK_LINES[language].expired);
        return;
      }
      const line = `${result === "cancelled" ? TASK_LINES[language].cancelled : TASK_LINES[language].cancelRequested} · ${taskId}`;
      const topic = await deps.topic?.(taskId);
      await telegram.send(line, {
        ...(topic?.id === cb.topic ? { replyTo: cb.messageId } : {}),
        source: "task_buttons",
        task: taskId,
        ...(topic === undefined ? {} : { topic }),
      });
      deps.onStage?.("telegram_task_cancel", { task: taskId, outcome: result });
      await answerQuery(cb.id, line);
    } finally {
      answering.delete(taskId);
    }
  }

  return { show, onCallback, cardMarkup };
}
