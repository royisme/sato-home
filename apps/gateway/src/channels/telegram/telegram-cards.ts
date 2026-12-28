// The task status cards (s-tg-7, telegram-design feature 6): one silent message per task, edited
// in place every tick, so the owner's phone shows what every task is doing without a sound. The
// card is pure code — every state word, minute and dollar comes from the history row, never from a
// model — and it is silent on purpose: completion and failure still speak through contact and
// escalation (s-tg-8), the card only shows.
//
// The tick polls `readHistory` (today's tasks, already tested) instead of a new hook in tasks.ts:
// the evidence changes far less often than hermes' 1.5 s progress bubble. Card message ids live in
// memory only: after a restart a running task gets a new card and the old one keeps its last text
// (found-not-fixed, accepted). Caller: `channels/telegram/telegram-channel.ts`.

import { splitFileLines } from "../../agent/deliverables";
import type { History, HistoryTask } from "../../agent/history";
import { TERMINAL_STATES, toolClassOf } from "../../agent/task-model";
import type { TaskState } from "../../types";
import type { Lang } from "../../voice/host-lines";
import type { SendTopic, Telegram } from "./telegram";
import type { ApiResult } from "./telegram-api";
import { taskCardEntities } from "./telegram-card-entities";
import { editFormatted, NOT_FOUND } from "./telegram-edit";
import { CARD_EXTRA_LINES, CARD_LINES } from "./telegram-lines";

const isTerminal = (task: HistoryTask): boolean =>
  TERMINAL_STATES.includes(task.status as TaskState);

/** After this long without a live move the card says so (the design's 3 minutes). */
const SILENT_AFTER_MS = 3 * 60_000;

/** The quote marks around the last output line: the line is data, not our words. */
const QUOTES: Record<Lang, [string, string]> = { zh: ["「", "」"], en: ['"', '"'] };

/**
 * One card's whole text, every value from the row (s-prog-4): the state word and the minutes with
 * their unit, the title's first line cut at 80, and, while the task lives, the stage — the live
 * report_progress line first (`readHistory` folds it into the summary), else the last evidence,
 * cut at 300 — the running tool class verb, the last output line as quoted data and, after three
 * minutes without a live move, the silence line. No task id, no raw tool name, no raw tool result.
 * Once the task is over the card shows only the state, the minutes, the cost and the title, no
 * stage: the result is the agent's to tell in its own turn and a status card shows no copy of it.
 * Pure: no deps.
 */
export function cardText(task: HistoryTask, nowMs: number, language: Lang): string {
  const extra = CARD_EXTRA_LINES[language];
  const state = CARD_LINES[language][task.status];
  const title = task.title.split("\n")[0]!.slice(0, 80);
  if (isTerminal(task)) {
    const parts = [
      ...(task.durationMs === null ? [] : [`${Math.round(task.durationMs / 60000)} ${extra.minutes}`]),
      ...(task.costUsd === null ? [] : [`$${task.costUsd.toFixed(2)}`]),
    ];
    return [[state, ...parts].join(" · "), title].join("\n");
  }
  const lines = [`${state} · ${Math.floor((nowMs - task.startedAt) / 60000)} ${extra.minutes}`, title];
  const stage = task.summary === null ? undefined : splitFileLines(task.summary).text.slice(0, 300);
  if (stage !== undefined) lines.push(stage);
  const live = task.live;
  if (live?.tool !== undefined) lines.push(extra.verbs[toolClassOf(live.tool)]);
  if (live !== undefined && live.line !== "") {
    const [open, close] = QUOTES[language];
    lines.push(`${open}${live.line}${close}`);
  }
  if (live !== undefined && live.movedAt > 0 && nowMs - live.movedAt >= SILENT_AFTER_MS) {
    lines.push(extra.silent(`${Math.floor((nowMs - live.movedAt) / 60000)} ${extra.minutes}`));
  }
  return lines.join("\n");
}

/** What the Bot API client needs; the real one is `createTelegramApi`'s return. */
type CardsApi = { call<T>(method: string, params: object): Promise<ApiResult<T>> };

export type TaskCardsDeps = {
  api: CardsApi;
  telegram: Telegram;
  chatId: number;
  /** Today's rows; `run.ts` passes `readHistory` over the server's database. */
  history(nowMs: number): Promise<History>;
  /** The live topic of the task's thread (`topics.ofTask`, k-tgtopic-1): a new card goes there. Absent, every card goes to main. */
  topic?(taskId: string): Promise<SendTopic | undefined>;
  now(): number;
  /** The language of the fixed lines: the owner's configured language (s-i18n-tg). */
  language(): Lang;
  /** The card tick; 15 s by default and never faster (the design's number). */
  intervalMs?: number;
  setTimer?: (handler: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearTimer?: (timer: ReturnType<typeof setInterval>) => void;
  onStage?(stage: string, fields?: Record<string, unknown>): void;
  /**
   * The card's keyboard (k-tg-cards-1, `buttons.cardMarkup`): Detail and a revision-bound Cancel
   * while the task lives, `{ inline_keyboard: [] }` once it is over, so the last edit strips the
   * dead buttons. Absent, no card carries a keyboard.
   */
  replyMarkup?(task: HistoryTask): Promise<object | undefined>;
  /** Bold state and title and a collapsed long stage (`taskCardEntities`), plain again on a 400 (k-tg-cards-1). */
  formatEntities?: boolean;
};

export type TaskCards = { start(): void; stop(): void; tick(): Promise<void> };

export function createTaskCards(deps: TaskCardsDeps): TaskCards {
  const intervalMs = deps.intervalMs ?? 15000;
  const setTimer = deps.setTimer ?? ((handler, ms) => setInterval(handler, ms));
  const clearTimer = deps.clearTimer ?? ((timer) => clearInterval(timer));
  /** taskId -> the card's message id, the text and keyboard (as JSON) it last showed and whether it is done for good. */
  type Card = { messageId: number; text: string; markup: string | undefined; final: boolean };
  const cards = new Map<string, Card>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let ticking = false;

  const remember = (task: HistoryTask, messageId: number, text: string, markup: object | undefined) =>
    cards.set(task.id, { messageId, text, markup: markup === undefined ? undefined : JSON.stringify(markup), final: isTerminal(task) });

  /** The edit landed (or the card already showed it). */
  const landed = (task: HistoryTask, card: Card, text: string, markup: object | undefined) => {
    card.text = text;
    card.markup = markup === undefined ? undefined : JSON.stringify(markup);
    card.final = isTerminal(task);
  };

  const entitiesOf = (text: string) => (deps.formatEntities === true ? taskCardEntities(text) : []);

  /** A new card, in the topic of the task's thread when it has a live one (k-tgtopic-1); an edit needs no topic. */
  const sendCard = async (task: HistoryTask, text: string, markup: object | undefined) => {
    const topic = await deps.topic?.(task.id);
    const entities = entitiesOf(text);
    return deps.telegram.send(text, {
      silent: true, source: "task_cards", task: task.id,
      ...(topic === undefined ? {} : { topic }),
      ...(markup === undefined ? {} : { replyMarkup: markup }),
      ...(entities.length === 0 ? {} : { entities }),
    });
  };

  /** One task on one tick: send, skip or edit per the state machine. `true` stops the tick (flood). */
  const handle = async (task: HistoryTask, text: string): Promise<boolean> => {
    const card = cards.get(task.id);
    if (card === undefined) {
      // It ended before this process saw it: no card, ever (the design's "no restart notices").
      if (isTerminal(task)) return false;
      const markup = await deps.replyMarkup?.(task);
      const sent = await sendCard(task, text, markup);
      if (sent.ok) remember(task, sent.messageIds[0]!, text, markup);
      return false;
    }
    if (card.final) return false;
    // A changed keyboard (a new revision, the task's end) is an edit even when the text is the same.
    const markup = await deps.replyMarkup?.(task);
    if (card.text === text && card.markup === (markup === undefined ? undefined : JSON.stringify(markup))) return false;
    // "message is not modified" counts as landed (`editFormatted`): the card already shows this text.
    const result = await editFormatted(deps.api, {
      chat_id: deps.chatId,
      message_id: card.messageId,
      text,
      ...(markup === undefined ? {} : { reply_markup: markup }),
    }, entitiesOf(text), deps.onStage);
    if (result.ok) {
      landed(task, card, text, markup);
      return false;
    }
    // A flood (hermes adapter.py:3858-3866): skip the rest of this tick; the next tick edits again.
    if (result.status === 429) return true;
    // The owner deleted the card: send a new one at once and edit that from now on.
    if (result.status === 400 && result.reason.includes(NOT_FOUND)) {
      const sent = await sendCard(task, text, markup);
      if (sent.ok) remember(task, sent.messageIds[0]!, text, markup);
      return false;
    }
    deps.onStage?.("telegram_card_failed", { task: task.id, reason: result.reason });
    return false;
  };

  const tick = async (): Promise<void> => {
    // One clock read for the tick: the rows and the minutes on the cards are the same moment.
    const now = deps.now();
    const history = await deps.history(now);
    for (const task of history.tasks) {
      if (await handle(task, cardText(task, now, deps.language()))) return;
    }
  };

  return {
    start() {
      timer = setTimer(() => {
        // A tick that is still running when the timer fires is skipped, never overlapped.
        if (ticking) return;
        ticking = true;
        void tick().finally(() => {
          ticking = false;
        });
      }, intervalMs);
    },
    stop() {
      if (timer === undefined) return;
      clearTimer(timer);
      timer = undefined;
    },
    tick,
  };
}
