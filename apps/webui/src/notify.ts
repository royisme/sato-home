// The page's notifications (k-webui-6), as OpenBot Cloud offers them (UI-MAP section 2): the offer's
// banner shows while the browser's permission is `default` and the owner has not chosen "Not now"
// (kept in `localStorage`). With permission `granted` and the tab hidden, the page shows one
// notification for each of: the open room's reply ends (its `running` goes from true to false while its
// stream stays open: a dropped stream also clears `running` and is not an end), another
// space's newest line grows and is not the owner's (the thread list read every `REFRESH_MS`), and a
// waiting item the page has not seen before (the attention read on the same timer). It reads only what
// the store already holds; what was there at the first read of each list is the baseline, not news.
// Each store change moves the baseline, so nothing seen while the tab was visible fires later.
//
// Callers: `App.tsx` starts one notifier on the store and opens a clicked room through `openFromNotice`;
// `Room.tsx` shows the banner. A test builds the
// notifier with its own permission, visibility and `show`.
import type { Attention, ThreadSummary } from "./api";
import { type Locale, ourText } from "./text";

/** Where "Not now" is kept, so the banner stays away in this browser. */
export const NOT_NOW_KEY = "homeagent.webui.notify.notNow";

/** What the notifier reads of the store's state. */
export type NotifyState = {
  threads: ThreadSummary[] | null;
  attention: Attention | null;
  rooms: Record<string, { running: boolean; streamOpen: boolean }>;
};

/** One notification: its text and the room a click opens (null: none to open). */
export type Notice = { text: string; conv: string | null; tag: string };

export type NotifierDeps = {
  locale: Locale;
  /** The browser's permission now (`Notification.permission`), or `unsupported` with no `Notification`. */
  permission: () => NotificationPermission | "unsupported";
  /** True while the page's tab is hidden (`document.visibilityState`). */
  hidden: () => boolean;
  /** The open room's conv, or null. */
  openConv: () => string | null;
  show: (notice: Notice) => void;
};

/** A space's name in the list, or the butler's for an item with no space. */
function spaceName(threads: readonly ThreadSummary[] | null, conv: string | null, locale: Locale): string {
  const found = conv === null ? undefined : threads?.find((thread) => thread.conv === conv);
  return found?.name ?? conv ?? ourText(locale, "member.butler");
}

/** Every waiting item's id with its space. */
const waiting = (attention: Attention): { id: string; conv: string | null }[] => [
  ...attention.requests.map((request) => ({ id: request.id, conv: request.conv })),
  ...attention.tasks.map((task) => ({ id: task.id, conv: task.conv })),
];

/**
 * The notifier: `update(next, prev)` runs on every store change (zustand's `subscribe` gives both) and
 * shows a notice for each new event while the tab is hidden and the permission is granted.
 */
export function createNotifier(deps: NotifierDeps): { update: (next: NotifyState, prev: NotifyState) => void } {
  /** Each space's newest seq as last read; null until the list's first read. */
  let seqs: Map<string, number> | null = null;
  /** Every waiting item's id read so far; null until the attention's first read. */
  let seen: Set<string> | null = null;

  const update = (next: NotifyState, prev: NotifyState): void => {
    const notices: Notice[] = [];
    const open = deps.openConv();
    const name = (conv: string | null) => spaceName(next.threads, conv, deps.locale);

    const room = open === null ? undefined : next.rooms[open];
    if (open !== null && prev.rooms[open]?.running === true && room?.running === false && room.streamOpen) {
      notices.push({
        text: ourText(deps.locale, "notify.finished", { space: name(open) }),
        conv: open,
        tag: `finished:${open}`,
      });
    }

    if (next.threads !== null && next.threads !== prev.threads) {
      const known = seqs;
      seqs = new Map(next.threads.map((thread) => [thread.conv, thread.lastSeq]));
      for (const thread of known === null ? [] : next.threads) {
        const before = known?.get(thread.conv) ?? 0;
        if (thread.conv === open || thread.lastSeq <= before || thread.last?.kind === "owner_said") continue;
        notices.push({
          text: ourText(deps.locale, "notify.message", { space: thread.name }),
          conv: thread.conv,
          tag: `message:${thread.conv}:${thread.lastSeq}`,
        });
      }
    }

    if (next.attention !== null && next.attention !== prev.attention) {
      const items = waiting(next.attention);
      const known = seen;
      seen = new Set([...(known ?? []), ...items.map((item) => item.id)]);
      for (const item of known === null ? [] : items.filter((each) => !known.has(each.id))) {
        notices.push({
          text: ourText(deps.locale, "notify.needsYou", { space: name(item.conv) }),
          conv: item.conv,
          tag: `waiting:${item.id}`,
        });
      }
    }

    if (notices.length === 0 || deps.permission() !== "granted" || !deps.hidden()) return;
    for (const notice of notices) deps.show(notice);
  };
  return { update };
}

/** The browser's permission, or `unsupported` when the page has no `Notification`. */
export function pagePermission(): NotificationPermission | "unsupported" {
  return typeof Notification === "undefined" ? "unsupported" : Notification.permission;
}

/** The panes that can cover a room, and the hash that opens one. */
export type NoticePanes = { closeSettings: () => void; closeBotForm: () => void; openRoom: (conv: string) => void };

/** What a notification's click opens: Settings and the bot form close, as a sidebar row's click does, then the room. */
export const openFromNotice =
  (panes: NoticePanes) =>
  (conv: string): void => {
    panes.closeSettings();
    panes.closeBotForm();
    panes.openRoom(conv);
  };

/** Shows one browser notification; a click focuses the window and opens its room (`openFromNotice`). */
export function showNotice(notice: Notice, openRoom: (conv: string) => void): void {
  const shown = new Notification(notice.text, { tag: notice.tag });
  shown.onclick = () => {
    window.focus();
    if (notice.conv !== null) openRoom(notice.conv);
    shown.close();
  };
}

/** Whether the banner offers notifications: the permission is undecided and "Not now" was not chosen. */
export function offerShown(
  permission: NotificationPermission | "unsupported",
  storage: Pick<Storage, "getItem"> | undefined,
): boolean {
  if (permission !== "default") return false;
  try {
    return storage?.getItem(NOT_NOW_KEY) !== "1";
  } catch {
    return true;
  }
}

/** Keeps "Not now" in this browser; a page that may not store shows the offer again next load. */
export function saveNotNow(storage: Pick<Storage, "setItem"> | undefined): void {
  try {
    storage?.setItem(NOT_NOW_KEY, "1");
  } catch {
    // nothing to keep: the banner is hidden for this page anyway
  }
}
