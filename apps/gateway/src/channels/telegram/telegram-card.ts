// Telegram's held state and host-command facts for the home card (k-chan-2), and the facts of its
// topics (k-tgtopic-1): whether topic mode is on, and the topic state of each thread. Called by
// `telegram-channel.ts`, which registers it as the channel's card; no I/O or probe here. Tests pass a channel snapshot and a clock.
import { TELEGRAM_FRESH_MS } from "../../ops/health";
import type { ChannelCard } from "../channel-tools";
import type { Telegram } from "./telegram";
import { COMMAND_MENU, hhmm } from "./telegram-commands";
import type { ThreadTopic } from "./telegram-topics";

/**
 * The topic facts: topic mode as `getMe` said, each thread by the text the agent names it with (`threads.label`,
 * `thread:<name>`, k-spaceid-1) with its topic (absent: none yet), and the owner's zone for a time.
 */
export type TopicFacts = { on: boolean; threads: { label: string; topic?: ThreadTopic }[]; timeZone: string };

/** What the card reads of the channel: the send client (undefined when not configured), the poll's last answer and the topic facts. */
type TelegramFacts = { telegram: Telegram | undefined; lastSuccess(): number | undefined; topics?(): TopicFacts };

/** One thread's topic as a fact: it has one, it has none yet, or the owner deleted it at a time. */
const topicLine = (thread: TopicFacts["threads"][number], timeZone: string): string =>
  `- ${thread.label}: ${thread.topic === undefined ? "no topic yet" : thread.topic.goneAt === undefined ? "topic" : `topic deleted by the owner at ${hhmm(thread.topic.goneAt, timeZone)}`}`;

/** The four states inferred only from configuration and the poll's last answered request. */
export type TelegramState = "not configured" | "configured, unconfirmed" | "ok" | "failed";

function telegramState(channel: TelegramFacts | undefined, now: () => number): TelegramState {
  if (channel === undefined || channel.telegram === undefined) return "not configured";
  const last = channel.lastSuccess();
  if (last === undefined) return "configured, unconfirmed";
  return now() - last <= TELEGRAM_FRESH_MS ? "ok" : "failed";
}

/** Undefined with no channel; its command facts apply in every state. */
export function telegramCard(
  channel: TelegramFacts | undefined,
  now: () => number = Date.now,
): ChannelCard {
  const topics = channel?.topics?.();
  return {
    name: "Telegram",
    state: telegramState(channel, now),
    notes: [
      "Telegram commands (answered by the host, not by you):",
      ...COMMAND_MENU.map((entry) => `- /${entry.command}: ${entry.description}`),
      ...(topics === undefined
        ? []
        : [`Topics in the owner's private chat: ${topics.on ? "on" : "off"}`, ...topics.threads.map((thread) => topicLine(thread, topics.timeZone))]),
    ],
  };
}
