// `conversation_read` (k-convread-1): the agent reads the lines of any conversation from the
// journal, as they were written, at any position and within a character budget. A cut spoken
// reply reads as what the owner heard (`saidText`); the turn's own context does not grow.
//
// Caller: `run.ts`, which registers the tool beside `createPostNote`. A test passes a temp
// database and a fixed time zone.

import { defineTool } from "@earendil-works/pi-durable";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { scrubSecrets } from "../agent/memory";
import { localStamp } from "../ops/wake";
import { createJournal, LINE_KINDS, saidText, speakerOf, type EventKind } from "./journal";
import type { Threads } from "./threads";

/** The default character budget of one read (section 2a: more than five minutes of talk). */
export const READ_CHARS = 4000;

export const CONVERSATION_READ_DESCRIPTION =
  "Read the lines of one of your conversations (page, device, telegram, chat, self or one of your threads (thread:<name>)) from the journal, as they were written: the owner's words, your replies (for a spoken reply that was cut, what the owner heard), the inputs the host gave a turn, your notes, your commands and your summaries. With no position it returns the newest lines. before returns the lines older than that line id; after returns the lines newer than it, starting at the oldest. It returns whole lines up to chars characters (default 4000, maximum 12000), oldest first, each as #<line id> <date> <time> <who>: <text>, under a first line that states the range and whether older or newer lines exist. A single line longer than chars is cut and says how many characters are missing; line=<line id> reads that one line alone, from offset (0-based characters, default 0) up to chars characters, and says the offset to continue from. line goes with neither before nor after; offset needs line. Secret values read as [secret]. The voice conversation page writes to the journal only after it moves to the coordinator. memory_search returns line ids of the same kind.";

const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });

/** Who wrote a line, as the read names it (the names of `controller/context.ts` and `wake`). */
export const WHO: Record<string, string> = { owner_said: "owner", agent_said: "you", wake: "host", note: "note", command: "command" };

export type ConversationReadDeps = {
  database: SqliteDatabase;
  /** The fixed conversations and every thread that exists, and the text that names one (`coordinator/threads.ts`). */
  threads: Pick<Threads, "existing" | "label">;
  timeZone: string;
  /** The values scrubbed from every line before it is cut (K12), as `conversation_search` scrubs them. */
  envValues?: () => readonly string[];
};

type LineRow = { seq: number; at: number; kind: EventKind; payload: string };

export function createConversationRead(deps: ConversationReadDeps) {
  const journal = createJournal(deps.database);
  const scrub = (value: string): string => scrubSecrets(value, deps.envValues?.() ?? []);
  const stampOf = (at: number) => localStamp(at, deps.timeZone).slice(-16);
  return defineTool({
    name: "conversation_read",
    description: CONVERSATION_READ_DESCRIPTION,
    parameters: obj({
      conversation: str({ minLength: 1 }),
      before: opt(int({ minimum: 1 })),
      after: opt(int({ minimum: 0 })),
      chars: opt(int({ minimum: 200, maximum: 12000 })),
      line: opt(int({ minimum: 1 })),
      offset: opt(int({ minimum: 0 })),
    }),
    replay: "safe",
    execute: async (args) => {
      if (args.before !== undefined && args.after !== undefined) return text("refused: give before or after, not both.");
      if (args.line !== undefined && (args.before !== undefined || args.after !== undefined)) {
        return text("refused: give line, or before or after, not both.");
      }
      if (args.offset !== undefined && args.line === undefined) return text("refused: offset goes with line.");
      const named = deps.threads.existing(args.conversation);
      if ("refused" in named) return text(`refused: ${named.refused}.`);
      const { conv } = named;
      const shown = deps.threads.label(conv);
      const chars = args.chars ?? READ_CHARS;
      if (args.line !== undefined) {
        // One line of this conversation only, of the kinds a read returns: never a page-only row or another conversation's.
        const row = await deps.database.get<LineRow>(
          `SELECT seq, at, kind, payload FROM ha_events WHERE conv = ? AND seq = ? AND kind IN (${LINE_KINDS.map(() => "?").join(", ")})`,
          conv, args.line, ...LINE_KINDS,
        );
        // A boundary: the payload is the journal's own JSON.
        const event = row === undefined ? undefined : { kind: row.kind, payload: JSON.parse(row.payload) as Record<string, unknown> };
        const whole = event === undefined ? "" : scrub(saidText(event));
        if (row === undefined || event === undefined || whole === "") return text(`refused: line #${args.line} was not found in ${shown}.`);
        const start = Math.min(args.offset ?? 0, whole.length);
        const end = Math.min(start + chars, whole.length);
        const more = end < whole.length ? ` Use line=${row.seq} offset=${end} to continue.` : "";
        const through = event.payload.through;
        const who = row.kind === "summary" ? `summary through #${typeof through === "number" ? through : "?"}` : speakerOf(event).speaker ?? WHO[row.kind];
        return text(`${shown}: line #${row.seq}, characters ${start}-${end} of ${whole.length}.${more}\n#${row.seq} ${stampOf(row.at)} ${who}: ${whole.slice(start, end)}`);
      }
      const yn = (yes: boolean) => (yes ? "yes" : "no");
      const { rows, older, newer } = await journal.lines(
        conv,
        { before: args.before, after: args.after },
        chars,
        LINE_KINDS,
        scrub,
      );
      if (rows.length === 0) {
        return text(`${shown}: no lines there. Older lines: ${yn(older)}. Newer lines: ${yn(newer)}.`);
      }
      const body = rows.map((row) => {
        const cut = row.missing > 0 ? ` [cut: ${row.missing} more characters]` : "";
        // A bot's line is named by the bot (k-bot-1); the butler's stays "you".
        const who = row.kind === "summary" ? `summary through #${row.through ?? "?"}` : row.speaker ?? WHO[row.kind];
        return `#${row.seq} ${stampOf(row.at)} ${who}: ${row.text}${cut}`;
      });
      return text([
        `${shown}: lines #${rows[0]!.seq} to #${rows.at(-1)!.seq}, oldest first. Older lines: ${yn(older)}. Newer lines: ${yn(newer)}.`,
        ...body,
      ].join("\n"));
    },
  });
}
