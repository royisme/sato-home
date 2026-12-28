// The reminder tools (`add_reminder`, `list_reminders`, `cancel_reminder`) the controller turn
// calls: thin registrations over `reach/reminders.ts`, which computes every date. A test builds
// them alone with a reminders host or without one.

import { defineTool, type ConversationId, type ToolRegistration } from "@earendil-works/pi-durable";
import { int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { Conv } from "../coordinator/journal";
import type { Reminders } from "../reach/reminders";

const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });
const weekdays = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;

/** What `add_reminder` does and takes (k-reminderto-2); the registration and the seam test share it. */
export const ADD_REMINDER_DESCRIPTION =
  "Keeps a reminder for a time. to names where it is told when it is due: page (the voice web page on the Mac), device (the room audio board) or telegram; without to, it is told in the conversation you keep it in, and in your own conversation (self) to is required. When it is due the host starts a turn of yours in that conversation with the reminder's text as its event, also during quiet hours; that turn is yours. If the owner is not present there (no page open, no board in the room), it goes to the conversation where the owner last spoke if the owner is present there, else to Telegram. A reminder spoken on the page or the board that the owner does not answer before that client goes to standby is given to your Telegram conversation with that fact. For once, days_from_today is a whole number (0 = today, 1 = tomorrow, 2 = the day after). time is 24-hour HH:MM in the owner's zone. repeat defaults to once; daily and weekly start at the next future occurrence. For weekly, pass weekday (mon..sun). Pass what the owner said; the host computes every date.";

/**
 * `reminders` is read at call time, as `host.models` is: a test that builds the tools alone passes none.
 * `convOf` names the conversation a call runs in (`threads.convOf`); absent, every call is the old conversation's.
 */
export function createReminderTools(reminders: () => Reminders | undefined, convOf: (id: ConversationId) => Conv | undefined = () => undefined) {
  const addReminder = defineTool({
    name: "add_reminder",
    description: ADD_REMINDER_DESCRIPTION,
    parameters: obj({
      text: str({ minLength: 1 }),
      days_from_today: int({ minimum: 0, maximum: 366 }),
      time: str({ minLength: 4 }),
      repeat: opt(oneOf(["once", "daily", "weekly"])),
      weekday: opt(oneOf(weekdays)),
      to: opt(oneOf(["page", "device", "telegram"])),
    }),
    execute: async (args, api) => {
      const host = reminders();
      if (host === undefined) return text("Reminders are not available here.");
      // The host computes the instant from the day count and the clock time; nothing is guessed.
      const dueAt = host.dueAt(args.days_from_today, args.time);
      if (Number.isNaN(dueAt)) {
        return text(`not added: ${args.time} is not a 24-hour HH:MM time. ${host.nowLine()}`);
      }
      // Without `to`, the reminder is told in the conversation it was kept in; `self`, a thread
      // (k-thread-1: no channel is its own) and the old conversation have no place of the owner's,
      // so nothing is kept until the agent names one.
      const conv = convOf(api.conversationId);
      const to = args.to ?? (conv === "page" || conv === "device" || conv === "telegram" ? conv : undefined);
      if (to === undefined) {
        return text(`not added: name where it is told when it is due (to: page, device or telegram). ${host.nowLine()}`);
      }
      const weekday = args.weekday === undefined ? undefined : weekdays.indexOf(args.weekday);
      const result = await host.add(args.text, dueAt, args.repeat, weekday, to);
      if (!result.added) return text(`not added: ${result.reason} ${host.nowLine()}`);
      return text(`${host.describe(result.reminder)} ${host.nowLine()}`);
    },
  });

  const listReminders = defineTool({
    name: "list_reminders",
    description: "List the reminders that are still coming up, soonest first.",
    parameters: obj({}),
    replay: "safe",
    execute: async () => {
      const host = reminders();
      if (host === undefined) return text("Reminders are not available here.");
      const pending = await host.list();
      if (pending.length === 0) return text(`No reminders are coming up. ${host.nowLine()}`);
      return text(
        `${pending.map((reminder) => host.describe(reminder)).join("\n")}\n${host.nowLine()}`,
      );
    },
  });

  const cancelReminder = defineTool({
    name: "cancel_reminder",
    description: "Cancel a pending reminder or end its repeating series, by its id from list_reminders.",
    parameters: obj({ id: str({ minLength: 1 }) }),
    execute: async (args) => {
      const host = reminders();
      if (host === undefined) return text("Reminders are not available here.");
      const cancelled = await host.cancel(args.id);
      return text(
        cancelled
          ? `reminder ${args.id} is cancelled.`
          : `no pending reminder has the id ${args.id}.`,
      );
    },
  });

  return [addReminder, listReminders, cancelReminder] as const satisfies readonly ToolRegistration[];
}
