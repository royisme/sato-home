// The routine tools (k-routine-1): the agent keeps its own text, enabled; at the due time the host
// hands that text back as a [routine] turn of the conversation `self`, whose reply nobody hears
// (d-routinedesc-1). Telegram `/routines` can turn a row off. `list_routines` and `cancel_routine`
// mirror the reminder tools; every date is computed by the host, never by the model.
// Each routine has the agent's own short title, its one line in the owner's /routines (k-rtntitle-1).
// `set_routine_title` gives a kept routine a title, or a new one, and changes nothing else (k-rtntitle-2).
// `add_routine` also takes a once routine's day offset and reason, and binds a routine kept inside a
// space to that space (evo-c1); every date stays the host's to compute.

import { defineTool, type ConversationId, type ToolRegistration } from "@earendil-works/pi-durable";
import { int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { isThread, type Conv } from "../coordinator/journal";
import type { Routines } from "../reach/routines";

const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });
const weekdays = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;

/**
 * The call id's trigger seq (`<seq>:<n>`, or `<seq>:bot:<name>:<n>` for a bot): what a space-bound
 * routine records as its source. Must not match a call id with no leading number.
 */
const sourceSeqOf = (callId: string): number | undefined => {
  const match = /^(\d+):/.exec(callId);
  return match === null ? undefined : Number(match[1]);
};

/**
 * `routines` is read at call time, as `host.models` is: a test that builds the tools alone passes none.
 * `convOf` names the conversation a call runs in (`threads.convOf`); absent, every call is the old
 * conversation's. Inside a space the call binds the routine to that space (evo-c1).
 */
export function createRoutineTools(routines: () => Routines | undefined, convOf: (id: ConversationId) => Conv | undefined = () => undefined) {
  const addRoutine = defineTool({
    name: "add_routine",
    description:
      "Keep a routine: at time (24-hour HH:MM in the owner's zone) the host gives text back to you as a [routine] turn of your own conversation self. Nobody hears or reads the reply of that turn; post_note from it starts a turn of one of the owner's conversations. repeat is once, daily or weekly (weekly needs weekday, mon..sun). For once, days_from_today names the day (0 is today in the owner's zone, at most 366 days ahead); a time already past today is refused, never moved to tomorrow, and days_from_today with daily or weekly is refused. reason is an optional note (at most 300 characters) stored with the routine and handed back with it. Kept inside a space, a routine is bound to that space: its [routine] turn states the space's current name. It starts enabled. The owner's Telegram /routines list, in the owner's language, shows each routine as one line: its title (at most 30 characters), when it runs and whether it is on, but not its text; the owner can turn it off there.",
    parameters: obj({
      text: str({ minLength: 1 }),
      title: str({ minLength: 1, maxLength: 30 }),
      repeat: oneOf(["once", "daily", "weekly"]),
      time: str({ minLength: 4 }),
      weekday: opt(oneOf(weekdays)),
      days_from_today: opt(int({ minimum: 0, maximum: 366 })),
      reason: opt(str({ minLength: 1, maxLength: 300 })),
    }),
    execute: async (args, api) => {
      const host = routines();
      if (host === undefined) return text("Routines are not available here.");
      const weekday = args.weekday === undefined ? undefined : weekdays.indexOf(args.weekday);
      // Inside a space the routine binds to it (evo-c1): the stable key, this turn's seq and this
      // call's id, which a rerun of the same call replays instead of keeping a second routine.
      // `api` is the harness's object; a direct call may omit it, and then nothing binds.
      const conv = api?.conversationId === undefined ? undefined : convOf(api.conversationId);
      const sourceSeq = conv !== undefined && isThread(conv) && api?.callId !== undefined ? sourceSeqOf(api.callId) : undefined;
      const result = await host.add({
        text: args.text,
        title: args.title,
        repeat: args.repeat,
        time: args.time,
        weekday,
        ...(args.days_from_today === undefined ? {} : { daysFromToday: args.days_from_today }),
        ...(args.reason === undefined ? {} : { reason: args.reason }),
        ...(conv !== undefined && isThread(conv) ? { conv } : {}),
        ...(sourceSeq === undefined ? {} : { sourceSeq }),
        ...(conv !== undefined && isThread(conv) ? { originCall: api.callId } : {}),
      });
      if (!result.added) return text(`not added: ${result.reason}`);
      return text(host.describe(result.routine));
    },
  });

  const listRoutines = defineTool({
    name: "list_routines",
    description: 'List the kept routines: each one\'s id, its title (or "no title"), when it runs, its text and whether it is enabled.',
    parameters: obj({}),
    replay: "safe",
    execute: async () => {
      const host = routines();
      if (host === undefined) return text("Routines are not available here.");
      const kept = await host.list();
      if (kept.length === 0) return text("No routines are kept yet.");
      return text(kept.map((routine) => host.describe(routine)).join("\n"));
    },
  });

  const cancelRoutine = defineTool({
    name: "cancel_routine",
    description: "Cancel a routine by its id from list_routines.",
    parameters: obj({ id: str({ minLength: 1 }) }),
    execute: async (args) => {
      const host = routines();
      if (host === undefined) return text("Routines are not available here.");
      const cancelled = await host.cancel(args.id);
      return text(
        cancelled ? `routine ${args.id} is cancelled.` : `no routine has the id ${args.id}.`,
      );
    },
  });

  const setRoutineTitle = defineTool({
    name: "set_routine_title",
    description:
      "Set the title of a kept routine, by its id from list_routines; its time, repeat, text and whether it is on do not change. The owner's Telegram /routines list shows the title (at most 30 characters) as the routine's one line, with when it runs and whether it is on. Returns the routine as list_routines shows it.",
    parameters: obj({ id: str({ minLength: 1 }), title: str({ minLength: 1, maxLength: 30 }) }),
    execute: async (args) => {
      const host = routines();
      if (host === undefined) return text("Routines are not available here.");
      const result = await host.setTitle(args.id, args.title);
      if (!result.set) return text(`not set: ${result.reason}`);
      return text(host.describe(result.routine));
    },
  });

  return [addRoutine, listRoutines, cancelRoutine, setRoutineTitle] as const satisfies readonly ToolRegistration[];
}
