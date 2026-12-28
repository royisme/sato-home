// `compact_conversation` (k-compact-1): keeps the agent's summary of one conversation in the
// journal, naming the line `through` it stands for. From the next turn of that conversation, the
// turn's history carries the summary and then the lines after `through`.
//
// Caller: `run.ts`, which registers the tool beside `createPostNote`. A test passes a temp database
// and a fixed clock.

import { defineTool } from "@earendil-works/pi-durable";
import { int, obj, str } from "@earendil-works/pi-schema";
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { append, HISTORY_KINDS, readFloor } from "./journal";
import type { Threads } from "./threads";

/** The longest summary a call may keep, in characters (k-compact-1). */
export const SUMMARY_CHARS = 3000;

export const COMPACT_CONVERSATION_DESCRIPTION =
  "Keep summary as your summary of one of your conversations (page, device, telegram, chat, self or one of your threads (thread:<name>)), standing for its lines up to and including the line id through, which conversation_read shows. From the next turn of that conversation, the turn carries this summary and then the lines after through, in place of the lines before. Every line stays in the journal, where conversation_read and memory_search still read it. A newer summary replaces an older one. At most 3000 characters. Returns how many lines the summary now stands for and how many follow it, or a refusal with its reason.";

const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });

export type CompactConversationDeps = {
  database: SqliteDatabase;
  /** The fixed conversations and every thread that exists (`coordinator/threads.ts`). */
  threads: Pick<Threads, "existing" | "label">;
  now?: () => number;
};

export function createCompactConversation(deps: CompactConversationDeps) {
  const now = deps.now ?? (() => Date.now());
  return defineTool({
    name: "compact_conversation",
    description: COMPACT_CONVERSATION_DESCRIPTION,
    parameters: obj({
      conversation: str({ minLength: 1 }),
      summary: str({ minLength: 1, maxLength: SUMMARY_CHARS }),
      through: int({ minimum: 1 }),
    }),
    // A replayed call writes the same summary text and `through`, changing nothing a turn reads.
    replay: "safe",
    execute: async (args) => {
      const named = deps.threads.existing(args.conversation);
      if ("refused" in named) return text(`refused: ${named.refused}.`);
      const { conv } = named;
      const shown = deps.threads.label(conv);
      const receipt = await deps.database.transaction(async (tx) => {
        const { reset, through: currentThrough, floor } = await readFloor(tx, conv);
        const lastRow = await tx.get<{ seq: number | null }>(
          `SELECT MAX(seq) AS seq FROM ha_events WHERE conv = ? AND kind IN (${HISTORY_KINDS.map(() => "?").join(", ")}) AND seq > ?`,
          conv,
          ...HISTORY_KINDS,
          reset,
        );
        const last = lastRow?.seq ?? null;
        if (last === null) return `refused: ${shown} has no lines to stand for.`;
        if (args.through <= reset) return `refused: ${shown} was reset at line #${reset}; its history starts after that line.`;
        if (currentThrough !== undefined && args.through < currentThrough) {
          return `refused: ${shown} has a summary through line #${currentThrough}; a new summary reaches at least that line.`;
        }
        if (args.through > last) return `refused: the newest line of ${shown} is #${last}.`;

        const counts = await tx.get<{ covered: number; following: number }>(
          `SELECT COUNT(CASE WHEN seq <= ? THEN 1 END) AS covered,
                  COUNT(CASE WHEN seq > ? THEN 1 END) AS following
             FROM ha_events
             WHERE conv = ? AND kind IN (${HISTORY_KINDS.map(() => "?").join(", ")}) AND seq > ?`,
          args.through,
          args.through,
          conv,
          ...HISTORY_KINDS,
          floor,
        );
        await append(tx, {
          at: now(),
          kind: "summary",
          conv,
          payload: { text: args.summary, through: args.through },
        });
        return `kept: the summary of ${shown} stands for its lines through #${args.through}, ${counts?.covered ?? 0} lines more than before; ${counts?.following ?? 0} lines follow it.`;
      });
      return text(receipt);
    },
  });
}
