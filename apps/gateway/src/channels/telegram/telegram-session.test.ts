// `/new` and `/compact` answers (s-tg-11): code decides, the model is not asked.
import { expect, test } from "bun:test";
import type { Conversation } from "../../agent/conversation";
import type { Lang } from "../../voice/host-lines";
import { createJournal } from "../../coordinator/journal";
import { openDb } from "../../db/open";
import { createSessionCommands } from "./telegram-session";
import { SESSION_LINES } from "./telegram-lines";

type Compact = Awaited<ReturnType<Conversation["compact"]>>;

const rig = async (options: { compact?: Compact; language?: Lang } = {}) => {
  const calls: string[] = [];
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  const db = await openDb(":memory:");
  const journal = createJournal(db.database);
  const commands = createSessionCommands({
    conversation: {
      compact: async () => {
        calls.push("compact");
        return options.compact ?? { outcome: "rotated", beforeTokens: 12345, afterTokens: 678 };
      },
    },
    journal,
    language: () => options.language ?? "en",
    onStage: (stage, fields) => void stages.push(fields === undefined ? { stage } : { stage, fields }),
  });
  return { commands, calls, stages, journal, close: () => db.close() };
};

test("/new starts the Telegram history afresh and touches nothing else", async () => {
  const h = await rig();
  try {
    await h.journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "[message_id 3]\nhello" } });
    await h.journal.add({ kind: "agent_said", conv: "telegram", payload: { reply_to: 1, full: "hi", heard: "hi", interrupted: false } });
    await h.journal.add({ kind: "owner_said", conv: "page", payload: { text: "on the page" } });
    expect(await h.commands.newSession()).toBe(SESSION_LINES.en.newStarted);
    expect(await h.journal.history("telegram", 12000)).toEqual([]);
    expect((await h.journal.history("page", 12000)).length).toBe(1);
    expect(h.calls).toEqual([]);
    expect(h.stages).toEqual([{ stage: "telegram_new_session" }]);
  } finally {
    await h.close();
  }
});

test("/compact runs whatever the speech cap says: one compact call", async () => {
  const h = await rig({ language: "zh" });
  expect(await h.commands.compact()).toBe(SESSION_LINES.zh.compacted(12345, 678));
  expect(h.calls).toEqual(["compact"]);
  await h.close();
});

test("each compact outcome maps to its line, in zh and en", async () => {
  const cases: [Compact["outcome"], (lines: (typeof SESSION_LINES)[Lang]) => string][] = [
    ["rotated", (lines) => lines.compacted(12345, 678)],
    ["aborted", (lines) => lines.failed],
    ["handoff_failed", (lines) => lines.failed],
    ["empty_handoff", (lines) => lines.failed],
    ["reset_failed", (lines) => lines.failed],
    ["busy", (lines) => lines.busy],
    ["fresh", (lines) => lines.fresh],
    ["off", (lines) => lines.off],
  ];
  for (const language of ["zh", "en"] as const) {
    for (const [outcome, line] of cases) {
      const h = await rig({ language, compact: { outcome, beforeTokens: 12345, afterTokens: 678 } });
      expect(await h.commands.compact()).toBe(line(SESSION_LINES[language]));
      expect(h.calls).toEqual(["compact"]);
      expect(h.stages[0]).toEqual({ stage: "telegram_compact", fields: { outcome, before: 12345, after: 678 } });
      await h.close();
    }
  }
  expect(SESSION_LINES.en.compacted(12345, 678)).toContain("12,345 -> 678");
});
