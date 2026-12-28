// `post_note` (k-self-1): the agent puts a note into another of its conversations. The note is an
// outbox row that names the conversation, written in one transaction with a journal `note` row of
// the calling conversation; delivery sends it to the owner or starts a turn for `self` or a thread (d-notesay-1).
// The id is the call's own, so a replayed call writes nothing twice. A note to `thread:<name>` goes to the thread of
// that name now (k-spaceid-1), and opens it in the same transaction when no thread has that name (k-thread-1): the
// host checks the name and nothing else. The row and the journal carry the thread's key; the texts name it by `label`.
// A note to `self` or a thread carries its chain's count and the row that would start the 101st
// turn of a chain is refused (k-hop-1).
//
// Caller: `run.ts`, which registers the tool beside `createTaskTools`; `delivery.ts` reads `isStaleNote`. A test passes a temp database,
// the real notifier, a fixed clock and a recording announce hook.

import { defineTool } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { carryOwnerWords } from "../executor/owner-words";
import { localStamp } from "../ops/wake";
import type { Notifier } from "../reach/notify";
import type { Notification } from "../types";
import { CHAIN_CAP, CHAIN_REFUSAL, chainOf } from "./chain";
import { append, type Conv } from "./journal";
import { convNamed, type Threads } from "./threads";

/** The longest note a call may write, in characters. */
export const NOTE_CHARS = 2000;

const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });

/** A note is stale in `conv` when an `owner_said` row there is newer than the `note` row this tool wrote for it (d-notestale-1); delivery reads it. */
export const isStaleNote = async (database: SqliteDatabase, conv: Conv, row: string): Promise<boolean> =>
  (await database.get(
    `SELECT 1 AS hit FROM ha_events AS note WHERE note.kind = 'note' AND json_extract(note.payload, '$.row') = ?
       AND EXISTS (SELECT 1 FROM ha_events AS said WHERE said.kind = 'owner_said' AND said.conv = ? AND said.seq > note.seq)`,
    row, conv,
  )) !== undefined;

export type PostNoteDeps = {
  database: SqliteDatabase;
  notifier: Pick<Notifier, "enqueue">;
  /** The conversation of the call, and the thread a note opens (`coordinator/threads.ts`). */
  threads: Pick<Threads, "convOf" | "open" | "keyOf" | "label">;
  /** The announce hook (`controller.announce`): delivery takes the new row. */
  announce(notification: Notification): void | Promise<unknown>;
  now(): number;
  timeZone: string;
};

export function createPostNote(deps: PostNoteDeps) {
  return defineTool({
    name: "post_note",
    description:
      "Put a note into another of your conversations: page, device, telegram, chat or self. chat, your text conversation with the owner on the page on the Mac, has its own history. to may also be thread:<name>, a thread of yours: a conversation for one long topic, with its own history. A note to a thread that does not exist opens it. A note to page, device, telegram or chat is your words for the owner: the host sends or speaks them as you wrote them, with no other turn, and keeps them as your line of that conversation; if the owner is not present there, they go to the conversation where the owner last spoke, or to Telegram. A note to self or to a thread starts a turn there with the note as its event; that turn is yours. During quiet hours a note to page, device, telegram or chat waits until they end, unless the owner wrote in the last 30 minutes. If the owner writes there before a waiting note is sent, the note is not sent: it comes back to you as an event of a turn in that conversation. A note to self starts at once. Returns a receipt.",
    parameters: obj({
      to: str({ minLength: 1 }),
      text: str({ minLength: 1, maxLength: NOTE_CHARS }),
    }),
    // The row's id is the call's: a rerun finds it and writes nothing.
    replay: "safe",
    execute: async (args, api) => {
      const from: Conv = deps.threads.convOf(api.conversationId) ?? "page";
      // The one check of `to` (D12): a fixed conversation or a thread name that passes the name rule.
      // A thread is found by its name (k-spaceid-1); a new name has no key until its row is inserted.
      const named = convNamed(args.to);
      if ("refused" in named) return text(`refused: ${named.refused}.`);
      const known = "conv" in named ? named.conv : deps.threads.keyOf(named.name);
      if (known === from) return text(`refused: this turn runs in ${deps.threads.label(from)}; a note goes to another conversation.`);
      // k-hop-1: a note to `self` or a thread starts a turn there, so it carries its chain's next
      // count; the row that would start the 101st turn of a chain is refused before any write.
      const starts = "name" in named || named.conv === "self";
      const hop = starts ? (await chainOf(deps.database, api.callId)) + 1 : 0;
      if (hop > CHAIN_CAP) return text(CHAIN_REFUSAL);
      // The name the agent gave is the thread's name once the note is written: the text `label` gives it.
      const applied = text(`applied: the note is queued for ${"name" in named ? `thread:${named.name}` : named.conv}.`);
      const id = `note-${from}-${api.callId}`;
      const at = deps.now();
      let opened = () => {};
      const row = await deps.database.transaction(async (tx) => {
        if ((await tx.get<{ id: string }>("SELECT id FROM ha_notifications WHERE id = ?", id)) !== undefined) return undefined;
        const opening = "name" in named ? await deps.threads.open(named.name, tx) : { conv: named.conv, apply: opened };
        opened = opening.apply;
        const to = opening.conv;
        const notification = await deps.notifier.enqueue({
          id,
          taskId: `note:${from}:${api.callId}`,
          revision: 0,
          kind: "note",
          priority: 2,
          conv: to,
          // A note that starts a turn carries its chain's count; one the owner reads starts none (k-hop-1).
          ...(starts ? { hop } : {}),
          text: `[note] You wrote this in your conversation ${deps.threads.label(from)}, at ${localStamp(at, deps.timeZone).slice(-5)}:\n${args.text}`,
        }, tx);
        await append(tx, { at, kind: "note", conv: from, payload: { to, text: args.text, row: id } });
        return { notification, to };
      });
      // The thread's row is committed: the index learns it before delivery starts its turn.
      opened();
      if (row !== undefined) {
        if (starts) carryOwnerWords(deps.threads.convOf(api.conversationId), row.to);
        await deps.announce(row.notification);
      }
      return applied;
    },
  });
}
