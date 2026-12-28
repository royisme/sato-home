// The routes' data in the shapes openbot's copied components take (k-webui-1): a thread as the
// `AgentProfile` one `SidebarAgentRow` and `ConversationHeader` draw (avatars now render via `BotAvatar`), its unread mark
// as a `SidebarAgentState`, a journal line as an `AgentMessage`, and an event row's split into its
// first line and the rest. Nothing here invents data: a field the route lacks is empty. (k-mention-1)
// One profile for the butler and each bot, which the composer's `@` picker and the timeline's author
// show, and the identities a draft's picks name.
//
// Callers: `Sidebar.tsx` and `Room.tsx` build rows and messages; `EventRow.tsx` splits its text;
// `Composer.tsx` and `Timeline.tsx` build the profiles and `Composer.tsx` reads a draft's picks. A
// test calls each function with fixed route data.

import type { ApprovalDecision, AskingRequest, Bot, ChatLine, ThreadSummary } from "./api";
import type { Section } from "./chatStore";
import { markdownPlainText } from "./conversation/MarkdownMessageText";
import { pinnedSpaces } from "./pins";
import { isUnread } from "./seen";
import { type Locale, ourText } from "./text";
import {
  type AgentMessage,
  type AgentProfile,
  chatTagReferences,
  type SidebarAgentState,
  type SidebarPinnedItem,
  serializeChatTagReference,
} from "./ui";

/** A thread as openbot's one-agent profile: the avatar's seed is the conv, the preview plain text. */
export function threadAgent(thread: Pick<ThreadSummary, "conv" | "name" | "lastSeq" | "last">): AgentProfile {
  return {
    id: thread.conv,
    name: thread.name,
    title: "",
    description: "",
    notifications: false,
    provider: "codex",
    model: "",
    reasoningEffort: "medium",
    threadId: null,
    avatarSeed: thread.conv,
    avatarHue: null,
    avatarUrl: null,
    updatedAt: thread.last === null ? null : new Date(thread.last.at).toISOString(),
    time: "",
    preview: thread.last === null ? "" : markdownPlainText(thread.last.text),
  };
}

/** The identity that answers when the owner picks no one, and that says a line with no speaker. */
export const BUTLER = "butler";

/** The prefix of a bot's profile id, so a bot named like a thread's conv or `butler` stays apart. */
const BOT_ID = "bot:";

/**
 * One identity of a space as openbot's agent profile: `butler` is id and seed `butler` with the
 * name `member.butler`; a bot is id and seed `bot:<name>` with its own name.
 */
export function memberProfile(identity: string, locale: Locale): AgentProfile {
  const butler = identity === BUTLER;
  const id = butler ? BUTLER : `${BOT_ID}${identity}`;
  return {
    id,
    name: butler ? ourText(locale, "member.butler") : identity,
    title: "",
    description: "",
    notifications: false,
    provider: "codex",
    model: "",
    reasoningEffort: "medium",
    threadId: null,
    avatarSeed: id,
    avatarHue: null,
    avatarUrl: null,
    updatedAt: null,
    time: "",
    preview: "",
  };
}

/** The most characters (code points) of a bot's duty line in the `@` picker (evo-a1). */
const DUTY_CHARS = 80;

/** A bot's duty in one line: the first non-empty line of its file's text, trimmed and cut. */
export function dutyLine(text: string): string {
  const line =
    text
      .split("\n")
      .map((each) => each.trim())
      .find((each) => each !== "") ?? "";
  return [...line].slice(0, DUTY_CHARS).join("");
}

/**
 * The `@` picker's agents in a space: none with no members, else the butler, then the members in
 * order, each bot with its duty line from `bots` (the picker's one description line).
 */
export function pickerAgents(
  members: readonly string[],
  locale: Locale,
  bots: readonly Pick<Bot, "name" | "text">[] = [],
): AgentProfile[] {
  if (members.length === 0) return [];
  return [BUTLER, ...members].map((identity) => ({
    ...memberProfile(identity, locale),
    description: dutyLine(bots.find((bot) => bot.name === identity)?.text ?? ""),
  }));
}

/** Who said a line or writes a partial: its speaker, `butler` when it names no one. */
export const speakerOf = (speaker: string | undefined): string => speaker ?? BUTLER;

/** Whether an agent's row shows its author: always, unless `before`, the line above, is the same speaker's. */
export const authorShown = (speaker: string, before: ChatLine | undefined): boolean =>
  !(before?.kind === "agent_said" && speakerOf(before.speaker) === speaker);

/** A pause this long puts the hour over the next line. */
const PAUSE_MS = 60 * 60 * 1000;

/** Whether a line stands under a time mark: the first one read, and one after a pause. */
export const timeMarked = (at: number, before: ChatLine | undefined): boolean =>
  before === undefined || at - before.at >= PAUSE_MS;

/** An approval the owner answered on this page: the room keeps its card where it was answered. */
export type AnsweredApproval = { request: AskingRequest; decision: ApprovalDecision; at: number };

/** The room's approvals answered after `line` and before `next`. */
export const answeredAfter = (
  answered: readonly AnsweredApproval[],
  conv: string,
  line: ChatLine,
  next: ChatLine | undefined,
): AnsweredApproval[] =>
  answered.filter(
    (each) => each.request.conv === conv && each.at >= line.at && (next === undefined || each.at < next.at),
  );

/** The butler and the `MEMBERS_MAX` (8) bots the page can write into a space. */
export const MAX_TO = 9;

/** Not inside a name or email; the trailing boundary is openbot's (k-everyone-1). */
const EVERYONE_WORD = /(?<![\p{L}\p{N}_.@])@everyone(?![\p{L}\p{N}_'’-])/iu;

/**
 * `to` starts with up to `MAX_TO` agent picks in draft order. A plain `@everyone` anywhere adds
 * the butler and then the space's members, uncut so the route can refuse a space over its cap.
 * Duplicates are dropped; in the text only agent tokens change, to `@<name>`.
 */
export function addressed(draft: string, members: readonly string[]): { to: string[]; text: string } {
  const picks = new Set<string>();
  let everyone = false;
  let text = "";
  let cursor = 0;
  for (const ref of chatTagReferences(draft)) {
    const gap = draft.slice(cursor, ref.start);
    everyone ||= members.length > 0 && EVERYONE_WORD.test(gap);
    text += gap;
    if (ref.kind === "agent") {
      picks.add(ref.id.startsWith(BOT_ID) ? ref.id.slice(BOT_ID.length) : ref.id);
      text += `@${ref.name}`;
    } else {
      text += draft.slice(ref.start, ref.end);
    }
    cursor = ref.end;
  }
  const tail = draft.slice(cursor);
  everyone ||= members.length > 0 && EVERYONE_WORD.test(tail);
  const to = [...picks].slice(0, MAX_TO);
  return { to: everyone ? [...new Set([...to, BUTLER, ...members])] : to, text: text + tail };
}

/** The draft with `name`'s chip in front, or unchanged when it already picks them (`?to=`, evo-a1). */
export function withPicked(draft: string, name: string): string {
  if (addressed(draft, []).to.includes(name)) return draft;
  return `${serializeChatTagReference("agent", name, `${BOT_ID}${name}`)} ${draft}`;
}

/** The picks a send would be refused for: a bot no longer a member, or one the last refusal named. */
export function invalidPicks(to: readonly string[], members: readonly string[], refused: readonly string[]): string[] {
  return to.filter((name) => name !== BUTLER && (!members.includes(name) || refused.includes(name)));
}

/**
 * The row's mark: unread (a mark, no count) when the newest line is past the one the owner saw,
 * except in the room that is open, whose lines are being read.
 */
export function rowState(
  thread: ThreadSummary,
  seenSeq: number,
  openConv: string | null,
): SidebarAgentState | undefined {
  return thread.conv !== openConv && isUnread(thread.lastSeq, seenSeq) ? { kind: "unread", count: 0 } : undefined;
}

/** A said line as openbot's message: the owner's is `you`, the agent's is `agent`; `time` as shown. */
export function lineMessage(line: ChatLine, time: string): AgentMessage {
  return {
    id: String(line.seq),
    author: line.kind === "owner_said" ? "you" : "agent",
    body: line.text,
    time,
    createdAt: new Date(line.at).toISOString(),
  };
}

/** The streaming reply of the turn in flight, as one agent message. */
export function partialMessage(text: string): AgentMessage {
  return { id: "partial", author: "agent", body: text, time: "", streaming: true };
}

/** An event row's words: a `member_unavailable` line (evo-0a) is the page's own sentence over its names, every other kind its text. */
export const eventText = (locale: Locale, line: ChatLine): string =>
  line.kind === "member_unavailable"
    ? ourText(locale, "line.unavailable", { names: line.names?.join(", ") ?? line.text })
    : line.text;

/** An event row's text: its first line, and the rest (null when there is no other line). */
export function splitEvent(text: string): { first: string; rest: string | null } {
  const trimmed = text.trim();
  const end = trimmed.indexOf("\n");
  if (end < 0) return { first: trimmed, rest: null };
  const rest = trimmed.slice(end + 1).trim();
  return { first: trimmed.slice(0, end).trim(), rest: rest === "" ? null : rest };
}

/**
 * Relative age of `at` compared to `now`: under a minute `"now"`, then `{n}m`, `{n}h`, `{n}d` up
 * to 6 days, then month and day.
 */
export function formatRelativeAge(
  at: number,
  now: number,
  locale: Locale,
  formatDate?: (date: Date) => string,
): string {
  const diffMs = Math.max(0, now - at);
  const sec = Math.floor(diffMs / 1000);
  if (sec < 60) return ourText(locale, "time.now");
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour}h`;
  const day = Math.floor(hour / 24);
  if (day <= 6) return `${day}d`;
  const date = new Date(at);
  if (formatDate !== undefined) return formatDate(date);
  return new Intl.DateTimeFormat(locale === "zh" ? "zh-CN" : "en-US", {
    month: "short",
    day: "numeric",
  }).format(date);
}

/** Filters spaces whose name or newest line (`last.text`) holds `query`, case-insensitive. */
export function filterSpaces(threads: readonly ThreadSummary[], query: string): ThreadSummary[] {
  const needle = query.trim().toLowerCase();
  if (needle === "") return [...threads];
  return threads.filter(
    (thread) =>
      thread.name.toLowerCase().includes(needle) ||
      (thread.last !== null &&
        (thread.last.text.toLowerCase().includes(needle) ||
          markdownPlainText(thread.last.text).toLowerCase().includes(needle))),
  );
}

function compareThreads(a: ThreadSummary, b: ThreadSummary): number {
  if (a.last !== null && b.last !== null) {
    if (b.last.at !== a.last.at) return b.last.at - a.last.at;
    return a.name.localeCompare(b.name);
  }
  if (a.last !== null) return -1;
  if (b.last !== null) return 1;
  return a.name.localeCompare(b.name);
}

/** Orders spaces: pinned spaces first (in pin order), then newest `last.at` first, no-line by name last. */
export function orderSpaces(
  threads: readonly ThreadSummary[],
  pins: readonly SidebarPinnedItem[],
): { pinned: ThreadSummary[]; unpinned: ThreadSummary[]; all: ThreadSummary[] } {
  const pinned = pinnedSpaces(threads, pins);
  const pinnedConvs = new Set(pinned.map((thread) => thread.conv));
  const unpinned = threads.filter((thread) => !pinnedConvs.has(thread.conv)).sort(compareThreads);
  return { pinned, unpinned, all: [...pinned, ...unpinned] };
}

/** Filters bots by name, case-insensitive. */
export function filterBots(bots: readonly Bot[], query: string): Bot[] {
  const needle = query.trim().toLowerCase();
  if (needle === "") return [...bots];
  return bots.filter((bot) => bot.name.toLowerCase().includes(needle));
}

/** Spaces whose `members` hold `botName`, newest `last.at` first, no-line by name last. */
export function botSpaces(botName: string, threads: readonly ThreadSummary[]): ThreadSummary[] {
  return threads.filter((thread) => thread.members.includes(botName)).sort(compareThreads);
}

/** What a section list shows (k-webui-5): nothing until the list is known; then, with a query, its hits or the
 * no-hit panel (a known empty list included); with none, the list's empty panel or its rows. */
export type ListView = "unknown" | "empty" | "noHit" | "rows";

export function listView(list: readonly unknown[] | null | undefined, query: string, hits: number): ListView {
  if (list === null || list === undefined) return "unknown";
  if (query.trim() !== "") return hits === 0 ? "noHit" : "rows";
  return list.length === 0 ? "empty" : "rows";
}

/** The section sidebar's two bodies (k-webui-5b): the Chats body stays mounted and is only hidden while Bots
 * shows, so its waiting group keeps an approval in flight (its disabled pair, its late notice) across a switch;
 * the Bots body is mounted only while it shows. */
export function sectionBodies(section: Section): { chats: "shown" | "hidden"; bots: "shown" | "absent" } {
  return section === "chats" ? { chats: "shown", bots: "absent" } : { chats: "hidden", bots: "shown" };
}
