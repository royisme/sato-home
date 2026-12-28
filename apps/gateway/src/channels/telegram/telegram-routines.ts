// `/routines` (s-routine-2): the owner's Telegram command lists each kept routine with Enable,
// Disable and Delete buttons. A button turns a row off or on — a chat text never does — and every button's `callback_data` (`rt:<op>:<id>:<0|1>`) carries the
// row's `enabled` value as it was when the keyboard was built. The tap re-reads the row through a
// compare-and-swap (`Routines.setEnabled`/`delete`), so a second tap of the same Enable button —
// or a tap on a list the owner already changed — changes nothing and is answered as expired.
//
// Callers: `channels/telegram/telegram-channel.ts` (the command in `extra` and the `rt` callback route).
// The list is written here from each row's fields: numbered, the state said once in the owner's
// language, the agent's text unchanged and no id; `describe` is the agent's (`list_routines`) and is
// not used here (d-rtnlist-1).
// A row with the agent's title is one line, its text left out; a row kept before titles shows its
// text unchanged. The host never writes, cuts or summarises a title (k-rtntitle-1).

import type { Routine, Routines } from "../../reach/routines";
import { localDateTime } from "../../reach/reminders";
import type { Lang } from "../../voice/host-lines";
import type { createTelegramApi } from "./telegram-api";
import type { TgCallback } from "./telegram-poll";

/** Telegram's own `callback_data` limit, in UTF-8 bytes. */
const CALLBACK_LIMIT_BYTES = 64;

const utf8Bytes = (value: string): number => new TextEncoder().encode(value).length;

/** Callback data is bounded in UTF-8 bytes, as Telegram requires. */
export function routineCallback(op: "e" | "d" | "x", id: string, enabled: boolean): string | undefined {
  const data = `rt:${op}:${id}:${enabled ? "1" : "0"}`;
  return utf8Bytes(data) <= CALLBACK_LIMIT_BYTES ? data : undefined;
}

/** Split the trailing enabled flag from the right, as the task callback parser does. */
export function parseRoutineCallback(
  data: string,
): { op: "e" | "d" | "x"; id: string; enabled: boolean } | undefined {
  const parts = data.split(":");
  if (parts.length < 4 || parts[0] !== "rt") return undefined;
  const op = parts[1];
  if (op !== "e" && op !== "d" && op !== "x") return undefined;
  const flag = parts.at(-1)!;
  if (flag !== "0" && flag !== "1") return undefined;
  const id = parts.slice(2, -1).join(":");
  return id === "" ? undefined : { op, id, enabled: flag === "1" };
}

/** A page tap's number: `rt:p:<page>`, the first page 0. */
export function parseRoutinePage(data: string): number | undefined {
  const match = /^rt:p:(\d{1,4})$/.exec(data);
  return match === null ? undefined : Number(match[1]);
}

/** Rows in one /routines message: ten rows keep the text under Telegram's 4096-character limit and the keyboard small. */
const ROUTINE_PAGE = 10;

/** The fixed lines of `/routines`; the schedule words come from the routine's own row. */
export const ROUTINE_LINES: Record<
  Lang,
  {
    header: string;
    /** The header of a list of more than one page: rows from..to of total. */
    headerPage: (from: number, to: number, total: number) => string;
    empty: string;
    daily: (time: string) => string;
    /** Sunday = 0, as `Routine.repeatWeekday`. */
    weekly: (day: number, time: string) => string;
    once: (date: string, time: string) => string;
    enable: string;
    disable: string;
    del: string;
    enabled: string;
    disabled: string;
    enabledLine: string;
    disabledLine: string;
    deletedLine: string;
    expired: string;
  }
> = {
  zh: {
    header: "例程：",
    headerPage: (from, to, total) => `例程（${from}–${to}，共 ${total}）：`,
    empty: "还没有例程。",
    daily: (time) => `每天 ${time}`,
    weekly: (day, time) => `每${["周日", "周一", "周二", "周三", "周四", "周五", "周六"][day]} ${time}`,
    once: (date, time) => `一次 ${date} ${time}`,
    enable: "启用",
    disable: "停用",
    del: "删除",
    enabled: "已启用",
    disabled: "未启用",
    enabledLine: "已启用。",
    disabledLine: "已停用。",
    deletedLine: "已删除。",
    expired: "已过期或已变更",
  },
  en: {
    header: "Routines:",
    headerPage: (from, to, total) => `Routines (${from}–${to} of ${total}):`,
    empty: "No routines yet.",
    daily: (time) => `Every day at ${time}`,
    weekly: (day, time) => `Every ${
      ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][day]
    } at ${time}`,
    once: (date, time) => `Once at ${date} ${time}`,
    enable: "Enable",
    disable: "Disable",
    del: "Delete",
    enabled: "enabled",
    disabled: "disabled",
    enabledLine: "Enabled.",
    disabledLine: "Disabled.",
    deletedLine: "Deleted.",
    expired: "Expired or changed",
  },
};

type CommandAnswer = { text: string; replyMarkup?: object };

export type RoutineListDeps = {
  api: Pick<ReturnType<typeof createTelegramApi>, "call">;
  /** The rows and their compare-and-swap writes: `reach/routines.ts` on the server's database. */
  routines: Pick<Routines, "list" | "setEnabled" | "delete">;
  /** The owner's zone, the one the routine store computes its times in (`config.quietHours.timeZone`). */
  timeZone: string;
  /** The language of the fixed lines: the owner's configured language (s-i18n-tg). */
  language(): Lang;
  onStage?(stage: string, fields?: Record<string, unknown>): void;
};

export type RoutineList = {
  /** The `/routines` answer: the rows with their keyboard. */
  show(page?: number): Promise<CommandAnswer>;
  /** One tap on one of the buttons. */
  onCallback(cb: TgCallback): Promise<void>;
};

export function createRoutineList(deps: RoutineListDeps): RoutineList {
  const { api } = deps;

  const answerQuery = (id: string, text: string): Promise<unknown> =>
    api.call("answerCallbackQuery", { callback_query_id: id, text });

  /** One row's buttons: the toggle it allows, and Delete, both bound to its enabled value now. */
  const rowButtons = (routine: Routine, lines: (typeof ROUTINE_LINES)[Lang], n: number) => {
    const toggle = routineCallback(routine.enabled ? "d" : "e", routine.id, routine.enabled);
    const del = routineCallback("x", routine.id, routine.enabled);
    const buttons = [
      ...(toggle === undefined ? [] : [{ text: `${n} ${routine.enabled ? lines.disable : lines.enable}`, callback_data: toggle }]),
      ...(del === undefined ? [] : [{ text: `${n} ${lines.del}`, callback_data: del }]),
    ];
    return buttons.length === 0 ? [] : [buttons];
  };

  async function show(page = 0): Promise<CommandAnswer> {
    const lines = ROUTINE_LINES[deps.language()];
    const rows = await deps.routines.list();
    if (rows.length === 0) return { text: lines.empty };
    const pages = Math.ceil(rows.length / ROUTINE_PAGE);
    const current = Math.min(Math.max(page, 0), pages - 1);
    const first = current * ROUTINE_PAGE;
    const shown = rows.slice(first, first + ROUTINE_PAGE);
    // Each row is written from its own fields: a titled row is one line — its title, its schedule in
    // the owner's language, its state said once — and the agent's text is left out; a row kept
    // before titles shows its schedule and state with its text unchanged on the next line. The id
    // never reaches the owner. A row keeps its number in the whole list.
    const rowBlocks = shown.map((routine, index) => {
      const stamp = routine.repeat === "once" ? localDateTime(routine.dueAt, deps.timeZone) : "";
      const when = routine.repeat === "daily"
        ? lines.daily(routine.repeatTime!)
        : routine.repeat === "weekly"
          ? lines.weekly(routine.repeatWeekday!, routine.repeatTime!)
          : lines.once(stamp.slice(0, 10), stamp.slice(11, 16));
      const state = routine.enabled ? lines.enabled : lines.disabled;
      const n = first + index + 1;
      return routine.title === undefined
        ? `${n}. ${when} · ${state}\n${routine.text}`
        : `${n}. ${routine.title} · ${when} · ${state}`;
    });
    const nav = [
      ...(current > 0 ? [{ text: "‹", callback_data: `rt:p:${current - 1}` }] : []),
      ...(current < pages - 1 ? [{ text: "›", callback_data: `rt:p:${current + 1}` }] : []),
    ];
    const header = pages > 1 ? lines.headerPage(first + 1, first + shown.length, rows.length) : lines.header;
    return {
      text: [header, ...rowBlocks].join("\n\n"),
      replyMarkup: {
        inline_keyboard: [
          ...shown.flatMap((routine, index) => rowButtons(routine, lines, first + index + 1)),
          ...(nav.length === 0 ? [] : [nav]),
        ],
      },
    };
  }

  /** The tap's own write: the compare-and-swap on the row, exactly as the button named it. */
  const apply = async (parsed: ReturnType<typeof parseRoutineCallback>): Promise<boolean> => {
    if (parsed === undefined) return false;
    if (parsed.op === "e") return deps.routines.setEnabled(parsed.id, false, true);
    if (parsed.op === "d") return deps.routines.setEnabled(parsed.id, true, false);
    return deps.routines.delete(parsed.id, parsed.enabled);
  };

  async function onCallback(cb: TgCallback): Promise<void> {
    const lines = ROUTINE_LINES[deps.language()];
    const edit = async (page: number): Promise<void> => {
      const answer = await show(page);
      await api.call("editMessageText", {
        chat_id: cb.chatId,
        message_id: cb.messageId,
        text: answer.text,
        ...(answer.replyMarkup === undefined ? {} : { reply_markup: answer.replyMarkup }),
      });
    };
    const page = parseRoutinePage(cb.data);
    if (page !== undefined) {
      await edit(page);
      deps.onStage?.("telegram_routine_page", { page });
      await answerQuery(cb.id, "");
      return;
    }
    const parsed = parseRoutineCallback(cb.data);
    // The page that held the row, read before the write; 0 when the row is gone.
    const before = parsed === undefined ? [] : await deps.routines.list();
    const at = before.findIndex((routine) => routine.id === parsed?.id);
    const changed = await apply(parsed);
    // A stale tap — the row is gone, or its enabled value no longer matches the button's — ends
    // here: the row is untouched and the phone hears it expired.
    if (!changed) {
      deps.onStage?.("telegram_routine_stale", { ...(parsed === undefined ? {} : { id: parsed.id }) });
      await answerQuery(cb.id, lines.expired);
      return;
    }
    // The tapped message is edited into the fresh list, so no dead button stays on the phone.
    await edit(at < 0 ? 0 : Math.floor(at / ROUTINE_PAGE));
    deps.onStage?.("telegram_routine_changed", { id: parsed!.id, op: parsed!.op });
    await answerQuery(
      cb.id,
      parsed!.op === "x" ? lines.deletedLine : parsed!.op === "e" ? lines.enabledLine : lines.disabledLine,
    );
  }

  return { show, onCallback };
}
