// Telegram's card state follows the last answered poll; its host command facts stay unchanged.
import { expect, test } from "bun:test";
import { TELEGRAM_FRESH_MS } from "../../ops/health";
import { telegramCard } from "./telegram-card";
import { COMMAND_MENU } from "./telegram-commands";

/** A pinned instant for the poll freshness boundary. */
const NOW = 10_000_000;
const channel = (lastSuccess: number | undefined): Parameters<typeof telegramCard>[0] => ({
  telegram: {} as never,
  lastSuccess: () => lastSuccess,
});

test("Telegram's card state follows the last answered poll", () => {
  expect(telegramCard(undefined, () => NOW).state).toBe("not configured");
  expect(telegramCard({ telegram: undefined, lastSuccess: () => NOW }, () => NOW).state).toBe("not configured");
  expect(telegramCard(channel(undefined), () => NOW).state).toBe("configured, unconfirmed");
  expect(telegramCard(channel(NOW - TELEGRAM_FRESH_MS), () => NOW).state).toBe("ok");
  expect(telegramCard(channel(NOW - TELEGRAM_FRESH_MS - 1), () => NOW).state).toBe("failed");
});

test("the default clock and a channel before startup are safe without injection", () => {
  expect(telegramCard(undefined)).toEqual({
    name: "Telegram",
    state: "not configured",
    notes: [
      "Telegram commands (answered by the host, not by you):",
      ...COMMAND_MENU.map((entry) => `- /${entry.command}: ${entry.description}`),
    ],
  });
  expect(telegramCard(channel(Date.now())).state).toBe("ok");
});

test("the card adds the topic facts: whether topics are on, and each thread's topic, none yet, or its deletion time in the owner's zone (k-tgtopic-1)", () => {
  // Purpose: prove the card states facts only, one line for topic mode and one per thread, with the deletion time as HH:MM in the owner's zone.
  const card = telegramCard({
    telegram: {} as never, lastSuccess: () => NOW,
    topics: () => ({
      on: true,
      timeZone: "America/Toronto",
      threads: [
        { label: "thread:法语", topic: { topic: 10 } },
        { label: "thread:面试" },
        { label: "thread:topic-11", topic: { topic: 11, goneAt: Date.parse("2026-11-16T14:05:00Z") } },
      ],
    }),
  }, () => NOW);
  expect(card.notes.slice(-4)).toEqual([
    "Topics in the owner's private chat: on",
    "- thread:法语: topic",
    "- thread:面试: no topic yet",
    "- thread:topic-11: topic deleted by the owner at 09:05",
  ]);
  const off = telegramCard({ telegram: {} as never, lastSuccess: () => NOW, topics: () => ({ on: false, timeZone: "UTC", threads: [] }) }, () => NOW);
  expect(off.notes.at(-1)).toBe("Topics in the owner's private chat: off");
});
