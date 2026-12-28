// The escalation's Telegram text and buttons stay in the owner's configured language (s-i18n-tg).
import { expect, test } from "bun:test";
import { openDb } from "../../db/open";
import { taskTitle } from "../../agent/task-model";
import { FIXED_LINES } from "../../voice/fixed-lines";
import { createEscalation } from "./telegram-escalate";
import { createNotifier } from "../../reach/notify";
import { APPROVAL_LINES } from "./telegram-lines";

for (const language of ["zh", "en"] as const) {
  test(`Telegram text stays in the configured ${language} (s-i18n-tg)`, async () => {
    const db = await openDb(":memory:");
    try {
      const now = Date.parse("2026-11-05T17:00:00Z");
      const notifier = createNotifier({ database: db.database, now: () => now,
        quiet: { start: "23:00", end: "08:00", timeZone: "UTC" } });
      const sent: { text: string; markup?: object }[] = [];
      const request = { taskId: "task-1", requestId: "request-1", prompt: "Bash?",
        summary: "Bash", revision: 1, digest: "0123456789abcdef", risk: "normal" as const };
      const escalation = createEscalation({
        notifier,
        telegram: {
          send: async (text, options) => {
            sent.push({ text, markup: options?.replyMarkup });
            return { ok: true, messageIds: [sent.length] };
          },
          sendFile: async () => ({ ok: false, reason: "unused" }),
        },
        requests: { requests: async () => [request] },
        title: (taskId) => taskTitle(db.database, taskId),
        now: () => now,
        language: () => language,
      });
      const approval = await notifier.enqueue({ id: "approval-1", taskId: request.taskId,
        requestId: request.requestId, revision: 1, kind: "approval_needed", priority: 1, text: request.prompt });
      await escalation.escalateApproval(approval);
      expect(sent[0]!.text).toBe(`task-1: Bash?\n${FIXED_LINES[language].approvalNote}`);
      const markup = sent[0]!.markup as { inline_keyboard: { text: string }[][] };
      expect(markup.inline_keyboard[0]!.map((button) => button.text))
        .toEqual([APPROVAL_LINES[language].allow, APPROVAL_LINES[language].deny]);
      const completed = await notifier.enqueue({ id: "completion-1", taskId: "task-2",
        revision: 1, kind: "completed", priority: 2, text: "Done" });
      await escalation.onExhausted(completed);
      expect(sent[1]!.text).toBe("task-2: Done");
    } finally {
      await db.close();
    }
  });
}
