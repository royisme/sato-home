// Final delivery (`channels/telegram/telegram-escalate.ts`) uses the stored text timestamp and
// never repeats a Telegram send.
import { expect, test } from "bun:test";
import { openDb } from "../../db/open";
import { taskTitle } from "../../agent/task-model";
import { createEscalation } from "./telegram-escalate";
import { createNotifier } from "../../reach/notify";

const SENT_AT = Date.parse("2026-11-05T18:00:00Z");
const FINAL_AT = SENT_AT + 105 * 60 * 1000;

for (const acknowledged of [false, true]) {
  test(`a texted row's final attempt ${acknowledged ? "keeps its acknowledgement" : "escalates the row"}`, async () => {
    const db = await openDb(":memory:");
    try {
      const notifier = createNotifier({
        database: db.database,
        now: () => FINAL_AT,
        quiet: { start: "23:00", end: "08:00", timeZone: "America/Toronto" },
      });
      const row = await notifier.enqueue({
        id: "n-1", taskId: "t-1", revision: 1, kind: "completed", priority: 2,
        text: "the checks passed",
      });
      await notifier.markTextSent(row.id, SENT_AT);
      if (acknowledged) await notifier.acknowledge(row.id);
      const sent: string[] = [];
      const escalation = createEscalation({
        notifier,
        telegram: {
          send: async (text) => {
            sent.push(text);
            return { ok: true, messageIds: [1] };
          },
          sendFile: async () => ({ ok: false, reason: "unused" }),
        },
        requests: { requests: async () => [] },
        title: (taskId) => taskTitle(db.database, taskId),
        now: () => FINAL_AT,
        language: () => "en",
      });

      // The earlier text already went out: the final attempt only marks the row, never a second send.
      expect(await escalation.sendText(row, { final: true })).toBe(true);
      expect(sent).toEqual([]);
      expect(await notifier.get(row.id)).toMatchObject({
        status: acknowledged ? "acknowledged" : "escalated",
        telegramSentAt: SENT_AT,
      });
    } finally {
      await db.close();
    }
  });
}
