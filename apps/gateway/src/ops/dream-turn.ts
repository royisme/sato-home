// The dream (k-self-1): once a day, while the owner is away, the host writes one input to the agent's
// own conversation `self`: the facts of the agent's files, then what was said since the
// last dream on the page and the board (the old conversation) and in the journal, whose lines include
// the threads (k-dreamthread-1). What `self` does with it is the agent's; its reply is kept in `self`
// like every reply there. The input and the dream's cursors commit together. Callers:
// `voice-background.ts` (the wiring) and the tests.
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import type { Conversation } from "../agent/conversation";
import type { ConversationEntry } from "../agent/conversation-entries";
import { capOf } from "../agent/dream-policy";
import { maybeDream, readDreamRow, type DreamRow } from "../agent/dream-run";
import { noteDate, noteFiles, type Stage } from "../agent/memory";
import { loadPersona, PERSONA_CAP, PERSONA_FILES } from "../agent/persona";
import { frictionBlock } from "../agent/friction-facts";
import { libraryBlock } from "../agent/library-use";
import { memoryOverlapBlock } from "../agent/memory-overlap";
import { config } from "../config";
import { saidText } from "../coordinator/journal";
import type { Label } from "../coordinator/threads";
import type { Notifier } from "../reach/notify";
import type { Presence } from "../reach/presence";
import type { Notification } from "../types";
import type { HostJob } from "./host-tick";
import { localStamp, selfInputRow } from "./wake";

/** Each line's text in the two blocks is cut to this many characters. */
const LINE_CUT = 300;
/** Each block holds at most this many characters of lines, keeping its newest. */
const BLOCK_CHARS = 10000;
/** The `[friction]` block counts the last this many days (k-frictionfacts-1). */
const FRICTION_DAYS = 14;

/** A journal row the dream reads: an owner's or the agent's words in a conversation the owner uses. */
export type DreamLine = { seq: number; at: number; conv: string; kind: "owner_said" | "agent_said"; text: string };

/** One block: the header, then the newest lines that fit, oldest first; empty when there are none. */
const block = (title: string, lines: string[]): string[] => {
  const kept: string[] = [];
  let used = 0;
  for (const line of [...lines].reverse()) {
    used += line.length + 1;
    if (used > BLOCK_CHARS) break;
    kept.unshift(line);
  }
  if (kept.length === 0) return [];
  const left = lines.length - kept.length;
  return [`${title} (${kept.length} lines, oldest first${left === 0 ? "" : `; ${left} older lines left out`}):`, ...kept];
};

export function dreamInput(
  now: number,
  timeZone: string,
  personaDir: string,
  row: DreamRow,
  entries: readonly ConversationEntry[],
  journal: readonly DreamLine[],
  /** The text a conversation is named by (`threads.label`, k-spaceid-1): a thread as `thread:<name>`. */
  label: Label,
  /** k-libuse-1: the `[library]` block (agent/library-use.ts), placed before the two blocks of lines. */
  library = "",
  /** k-frictionfacts-1: the `[friction]` block (agent/friction-facts.ts), placed right after `[library]`. */
  friction = "",
  /** k-memoverlap-1: the `[overlap]` block (agent/memory-overlap.ts), placed right after `[friction]`. */
  overlap = "",
): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone, weekday: "long", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(now)).map((part) => [part.type, part.value]));
  const notes = lstatSync(join(personaDir, "memory"), { throwIfNoEntry: false })?.isSymbolicLink()
    ? [] : noteFiles(join(personaDir, "memory"));
  let uncapped = 0;
  const loaded = loadPersona(personaDir, (_stage, fields) => { uncapped = fields!.length as number; });
  return [
    `[dream] Now ${parts.weekday} ${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}. The host starts this turn once a day while the owner is away.`,
    row.lastDoneDay === undefined ? "There was no previous dream." : `The last dream's day was ${row.lastDoneDay}.`,
    ...notes.filter((file) => /^\d{4}-\d{2}-\d{2}\.md$/.test(file.name)
      && (row.lastDoneDay === undefined || file.name.slice(0, 10) >= row.lastDoneDay))
      .map((file) => `Daily note memory/${file.name}: ${readFileSync(file.path, "utf8").trimEnd().split("\n").length} lines.`),
    ...PERSONA_FILES.map((name) => {
      const path = join(personaDir, name);
      const chars = lstatSync(path, { throwIfNoEntry: false })?.isFile() ? readFileSync(path, "utf8").length : 0;
      return `${name}: ${chars} characters; cap ${capOf(name)}.`;
    }),
    `Loaded core total: ${uncapped || loaded.length} characters; cap ${PERSONA_CAP}.`,
    ...notes.slice(0, 50).map((file) => `memory/${file.name}: ${readFileSync(file.path, "utf8").length} characters.`),
    ...(library === "" ? [] : [library]),
    ...(friction === "" ? [] : [friction]),
    ...(overlap === "" ? [] : [overlap]),
    ...block("Since the last dream, on the page and the board",
      entries.map((entry) => `${entry.role === "user" ? "owner" : "you"}: ${entry.text.slice(0, LINE_CUT)}`)),
    ...block("Since the last dream, in the journal",
      journal.map((line) => `${label(line.conv)} ${line.kind === "owner_said" ? "owner" : "you"} ${localStamp(line.at, timeZone).slice(-11)}: ${line.text.slice(0, LINE_CUT)}`)),
  ].join("\n");
}

export function dreamJobOf(deps: {
  database: SqliteDatabase;
  conversation: Pick<Conversation, "readEntries">;
  presence: Pick<Presence, "lastOwnerInputAt">;
  notifier: Pick<Notifier, "enqueue">;
  /** The announce hook (`controller.announce`): delivery takes the new row. */
  announce(notification: Notification): void | Promise<unknown>;
  /**
   * `library` is the `[library]` block, built here from `runDir` (default `config.workspace.root`); `friction` is the
   * `[friction]` block of the last 14 days (k-frictionfacts-1); `overlap` is the `[overlap]` block of `personaDir`'s
   * notes (k-memoverlap-1).
   */
  input(now: number, row: DreamRow, entries: ConversationEntry[], journal: DreamLine[], library: string, friction: string, overlap: string): string;
  runDir?: string;
  /** The persona directory whose `memory/` the `[overlap]` block reads; no block when it is not given. */
  personaDir?: string;
  onStage: Stage;
}): HostJob {
  const gate = { running: false, day: undefined as string | undefined };
  return {
    name: "dream",
    run: async (now) => {
      const lastInput = deps.presence.lastOwnerInputAt();
      if (lastInput !== undefined && now - lastInput < 10 * 60_000) return;
      await maybeDream({
        gate, now: () => now, readState: () => readDreamRow(deps.database), onStage: deps.onStage,
        run: async () => {
          const row = await readDreamRow(deps.database);
          const exported = await deps.conversation.readEntries(row.cursor);
          const journalSeq = (await deps.database.get<{ journal_seq: number | null }>(
            "SELECT journal_seq FROM ha_dream WHERE id = 1",
          ))?.journal_seq ?? 0;
          const journal = (await deps.database.all<{ seq: number; at: number; conv: string; kind: DreamLine["kind"]; payload: string }>(
            `SELECT seq, at, conv, kind, payload FROM ha_events
              -- A thread's key still starts with thread: (k-spaceid-1), so this LIKE takes every thread.
              WHERE kind IN ('owner_said', 'agent_said') AND (conv IN ('page', 'device', 'telegram', 'chat') OR conv LIKE 'thread:%') AND seq > ?
              ORDER BY seq`,
            journalSeq,
          )).map((event): DreamLine => ({
            seq: event.seq, at: event.at, conv: event.conv, kind: event.kind,
            text: saidText({ kind: event.kind, payload: JSON.parse(event.payload) as Record<string, unknown> }),
          }));
          const day = noteDate(new Date(now));
          if (exported.entries.length === 0 && journal.length === 0) {
            await deps.database.run(
              `INSERT INTO ha_dream (id, last_status, last_done_day) VALUES (1, 'no_new_entries', ?)
               ON CONFLICT (id) DO UPDATE SET last_status = excluded.last_status, last_done_day = excluded.last_done_day`,
              day,
            );
            return { status: "no_new_entries" };
          }
          // k-libuse-1: a failure to read the records leaves the block out, never the dream (E3).
          const library = await libraryBlock(deps.database, deps.runDir ?? config.workspace.root, {
            now, since: row.lastRunAt ?? now - 30 * 86_400_000, timeZone: config.quietHours.timeZone,
          }).catch(() => "");
          // k-frictionfacts-1: a failure to read the friction facts leaves the block out, never the dream (E3).
          const friction = await frictionBlock(deps.database, { now, days: FRICTION_DAYS, timeZone: config.quietHours.timeZone }).catch(() => "");
          // k-memoverlap-1: a failure to read the notes leaves the block out, never the dream (E3).
          let overlap = "";
          try {
            overlap = deps.personaDir === undefined ? "" : memoryOverlapBlock(deps.personaDir);
          } catch {
            overlap = "";
          }
          const text = deps.input(now, row, exported.entries, journal, library, friction, overlap);
          const notification = await deps.database.transaction(async (tx) => {
            const queued = await deps.notifier.enqueue(selfInputRow("self:dream", "dream", text), tx);
            await tx.run(
              `INSERT INTO ha_dream (id, cursor, journal_seq, last_run_at, last_status, last_done_day) VALUES (1, ?, ?, ?, 'applied', ?)
               ON CONFLICT (id) DO UPDATE SET cursor = excluded.cursor, journal_seq = excluded.journal_seq,
                 last_run_at = excluded.last_run_at, last_status = excluded.last_status, last_done_day = excluded.last_done_day`,
              exported.cursor, journal.at(-1)?.seq ?? journalSeq, now, day,
            );
            return queued;
          });
          await deps.announce(notification);
          return { status: "applied" };
        },
      });
    },
  };
}
