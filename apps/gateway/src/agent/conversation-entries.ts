// The dream pass's export (dream.ts, via `conversation.readEntries`): page the committed entries
// after a cursor and keep the owner's turns, their text only.
//
// Called by `conversation.ts`; it calls `conversation-stream.ts` for `Root` and `entryText`.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  AssistantEntry,
  UserEntry,
  type Cursor,
  type EntryId,
  type EntryRecord,
} from "@earendil-works/pi-durable";
import { entryText, type Root } from "./conversation-stream";

const context = BACKGROUND_CONTEXT;

/** One exported entry: what the dream pass keeps from the conversation. */
export type ConversationEntry = { id: string; role: "user" | "assistant"; text: string };

export type ReadEntriesResult = { entries: ConversationEntry[]; cursor: string };

/** One page of the entry scan, and the cap: 500 turns are more than one night's dream needs. */
const ENTRY_PAGE = 200;
export const ENTRY_EXPORT_CAP = 500;

/**
 * `EntryId` is a branded number and `minEntryId` is inclusive, so the cursor after entry `n` is
 * `minEntryId = n + 1`. A cursor that is not a plain non-negative integer starts the scan from the
 * oldest entry, because re-reading is harmless and skipping is not.
 */
const entryAfter = (cursor: string | undefined): EntryId | undefined => {
  if (cursor === undefined || cursor === "") return undefined;
  const id = Number(cursor);
  if (!Number.isSafeInteger(id) || id < 0) return undefined;
  return (id + 1) as EntryId;
};

/** The role of an entry that carries conversation text; anything else (reset, system, tool result) is not. */
export const roleOf = (entry: EntryRecord): "user" | "assistant" | undefined => {
  if (entry.kind === UserEntry.kind) return "user";
  if (entry.kind === AssistantEntry.kind) return "assistant";
  return undefined;
};

/**
 * Page the committed entries after `afterCursor` in id order and map the owner's turns to their
 * text. Pi Durable keeps every entry a reset or compaction left behind, so an old turn stays
 * readable after the host rotated the live context; a test reads one across a rotation.
 */
export async function readConversationEntries(
  root: Root,
  afterCursor: string | undefined,
): Promise<ReadEntriesResult> {
  const entries: ConversationEntry[] = [];
  const minEntryId = entryAfter(afterCursor);
  const query = {
    order: "ascending" as const,
    ...(minEntryId === undefined ? {} : { minEntryId }),
  };
  let cursor: Cursor | undefined;
  // Only a mapped entry moves the cursor: an entry the dream skips is read again next time, which
  // costs one page and never loses the end of a transcript.
  let last = afterCursor ?? "";
  while (entries.length < ENTRY_EXPORT_CAP) {
    const page = await root.entries(query, ENTRY_PAGE, cursor, context);
    for (const entry of page.items) {
      const role = roleOf(entry);
      if (role === undefined) continue;
      const text = entryText(entry).trim();
      // A tool-call turn has no text, and a failed generation has none either: neither is memory.
      if (text === "") continue;
      entries.push({ id: String(entry.id), role, text });
      last = String(entry.id);
      if (entries.length >= ENTRY_EXPORT_CAP) break;
    }
    if (page.next === undefined) break;
    cursor = page.next;
  }
  return { entries, cursor: last };
}
