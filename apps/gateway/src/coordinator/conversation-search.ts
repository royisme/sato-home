// `conversation_search` (k-almatools-1): the agent finds where a word or phrase was said in any of its
// conversations, so it can then read the lines around a hit with `conversation_read`. The host matches a
// plain case-insensitive substring and returns the newest hits grouped by conversation; it ranks, filters
// and recommends nothing else (K2). `widget` rows are never searched, so a widget's raw HTML never enters
// a prompt. Every snippet is scrubbed of secrets before it is returned (K12).
//
// Caller: `wiring/tasks.ts`, which registers the tool beside `conversation_read`. A test passes a temp
// database, a fixed time zone and its own secret values.

import { defineTool } from "@earendil-works/pi-durable";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { scrubSecrets } from "../agent/memory";
import { localStamp } from "../ops/wake";
import { WHO } from "./conversation-read";
import { saidText, speakerOf, type Conv, type EventKind } from "./journal";
import type { Threads } from "./threads";

/** The kinds a search reads; `widget` is left out so its HTML never reaches a prompt. */
const SEARCH_KINDS: readonly EventKind[] = ["owner_said", "agent_said", "wake", "note", "summary"];
/** Conversations returned when the call names no limit. */
export const SEARCH_DEFAULT_LIMIT = 8;
/** Hits kept per conversation, newest first. */
export const SEARCH_HITS_PER_CONV = 3;
/** The longest snippet in characters, taken around the match. */
export const SEARCH_SNIPPET_CHARS = 240;
/** The longest whole answer in characters. */
export const SEARCH_OUTPUT_CHARS = 8000;
/** Candidate rows read from the database per call: the newest matches bound the work of one search. */
const SEARCH_ROW_CAP = 600;

export const CONVERSATION_SEARCH_DESCRIPTION =
  "Search the lines of your conversations (page, device, telegram, chat, self and your threads (thread:<name>)) in the journal for a word or phrase: the owner's words, your replies (for a spoken reply that was cut, what the owner heard), the host's wake inputs, your notes and your summaries. The match is a case-insensitive substring of a line's text or of a conversation's name. conversation limits the search to one conversation. It returns the newest matching conversations (limit, default 8, maximum 20), each with up to 3 newest matching lines as #<line id> <date> <time> <who>: <snippet of up to 240 characters around the match>, at most 8000 characters in all. conversation_read with before or after a line id reads the lines around a hit.";

const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });

/** The said text of a row in SQL, as `saidText` reads it, for the candidate filter only. */
const SAID_SQL = `COALESCE(CASE kind WHEN 'agent_said' THEN CASE WHEN json_extract(payload, '$.interrupted') = 1
  AND json_type(payload, '$.heard') = 'text' THEN json_extract(payload, '$.heard') ELSE json_extract(payload, '$.full') END
  ELSE json_extract(payload, '$.text') END, '')`;

type Row = { seq: number; at: number; kind: EventKind; conv: Conv; payload: string };

export type ConversationSearchDeps = {
  database: SqliteDatabase;
  /** The fixed conversations and every thread that exists, and the text that names one (`coordinator/threads.ts`). */
  threads: Pick<Threads, "existing" | "label">;
  timeZone: string;
  /** The secret values to scrub, read at call time; absent: nothing is scrubbed. */
  envValues?: () => readonly string[];
};

/** Up to `SEARCH_SNIPPET_CHARS` of one line, on one line, centred on the first match of `needle` (the start when none). */
const snippetOf = (line: string, needle: string): string => {
  const flat = line.replace(/\s+/g, " ").trim();
  if (flat.length <= SEARCH_SNIPPET_CHARS) return flat;
  const want = needle.replace(/\s+/g, " ");
  const found = flat.toLowerCase().indexOf(want);
  const start = found < 0 ? 0 : Math.max(0, Math.min(flat.length - SEARCH_SNIPPET_CHARS, found - Math.floor((SEARCH_SNIPPET_CHARS - want.length) / 2)));
  const end = start + SEARCH_SNIPPET_CHARS;
  return `${start > 0 ? "..." : ""}${flat.slice(start, end)}${end < flat.length ? "..." : ""}`;
};

export function createConversationSearch(deps: ConversationSearchDeps) {
  const scrub = (value: string): string => (deps.envValues === undefined ? value : scrubSecrets(value, deps.envValues()));
  return defineTool({
    name: "conversation_search",
    description: CONVERSATION_SEARCH_DESCRIPTION,
    parameters: obj({
      query: str({ minLength: 1 }),
      conversation: opt(str()),
      limit: opt(int({ minimum: 1, maximum: 20 })),
    }),
    replay: "safe",
    execute: async (args) => {
      const query = args.query.trim();
      if (query === "") return text("refused: query is empty.");
      const needle = query.toLowerCase();
      let only: Conv | undefined;
      if (args.conversation !== undefined && args.conversation.trim() !== "") {
        const named = deps.threads.existing(args.conversation.trim());
        if ("refused" in named) return text(`refused: ${named.refused}.`);
        only = named.conv;
      }
      const limit = Math.min(20, Math.max(1, args.limit ?? SEARCH_DEFAULT_LIMIT));
      const kindMarks = SEARCH_KINDS.map(() => "?").join(", ");
      // Conversations whose own name matches: every line of theirs is a candidate.
      const convs = only !== undefined ? [only] : (await deps.database.all<{ conv: Conv }>(
        "SELECT DISTINCT conv FROM ha_events WHERE conv IS NOT NULL",
      )).map((row) => row.conv);
      const named = convs.filter((conv) => deps.threads.label(conv).toLowerCase().includes(needle));
      const nameMarks = named.map(() => "?").join(", ");
      const rows = await deps.database.all<Row>(
        `SELECT seq, at, kind, conv, payload FROM ha_events
          WHERE conv IS NOT NULL ${only !== undefined ? "AND conv = ?" : ""} AND kind IN (${kindMarks})
            AND (instr(lower(${SAID_SQL}), ?) > 0${named.length > 0 ? ` OR conv IN (${nameMarks})` : ""})
          ORDER BY seq DESC LIMIT ?`,
        ...(only !== undefined ? [only] : []), ...SEARCH_KINDS, needle, ...named, SEARCH_ROW_CAP,
      );
      // Grouped by conversation in the order of each one's newest hit; a line counts only if its scrubbed text
      // still matches, so a secret value is never found by searching for it.
      const groups = new Map<Conv, string[]>();
      for (const row of rows) {
        const hits = groups.get(row.conv) ?? [];
        if (hits.length >= SEARCH_HITS_PER_CONV || (!groups.has(row.conv) && groups.size >= limit)) continue;
        // A boundary: the payload is the journal's own JSON.
        const event = { kind: row.kind, payload: JSON.parse(row.payload) as Record<string, unknown> };
        const line = scrub(saidText(event));
        if (line.trim() === "" || (!line.toLowerCase().includes(needle) && !named.includes(row.conv))) continue;
        const who = row.kind === "summary" ? "summary" : speakerOf(event).speaker ?? WHO[row.kind];
        hits.push(`#${row.seq} ${localStamp(row.at, deps.timeZone).slice(-16)} ${who}: ${snippetOf(line, needle)}`);
        groups.set(row.conv, hits);
      }
      const shownQuery = scrub(query);
      if (groups.size === 0) return text(`No matching conversation lines for "${shownQuery}".`);
      const blocks: string[] = [];
      let shown = 0;
      // Whole conversation blocks only, newest first, while they fit the budget beside the head line.
      let used = 200;
      for (const [conv, hits] of groups) {
        const block = [`${deps.threads.label(conv)}:`, ...hits].join("\n");
        if (used + block.length + 1 > SEARCH_OUTPUT_CHARS) break;
        blocks.push(block);
        shown += hits.length;
        used += block.length + 1;
      }
      const out = [`${shown} matching lines in ${blocks.length} conversations for "${shownQuery}", newest first. conversation_read with before or after a line id reads the lines around it.`, ...blocks];
      if (blocks.length < groups.size) out.push("[more matches left out: output budget reached]");
      return text(out.join("\n"));
    },
  });
}
