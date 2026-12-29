// The coordinator's journal (k-coord-1, design K3 and section 5.1): one ordered table, `ha_events`,
// that every conversation and every task writes to. A conversation's history is the rows that carry
// its name; the short record of the others is the newest rows that carry another name, thread rows bounded; task rows
// carry no conversation. A row is appended inside the caller's transaction, so it commits with the
// change it records.
//
// Callers: `coordinator/intake.ts`, `controller/turn.ts`, `controller/context.ts`,
// `coordinator/recover.ts`, `agent/tasks.ts` (`append` and `taskJournalRow`), `agent/task-commands.ts`
// (`command` rows) and `run.ts`. A test passes a temp database.

import type { SqliteDatabase, SqliteExecutor } from "@earendil-works/pi-durable/storage/sqlite";
import type { TaskEvent } from "../executor/types";
import { SAID_SQL, shownChars, twoMinds } from "./heard";
import { type HistoryWindowView, inspectHistoryWindow } from "./history-view";

/** The fixed conversations (design K3): the page's voice and text, the device, Telegram and the agent's own. */
export type OwnConv = "page" | "device" | "telegram" | "self" | "chat";

/**
 * A thread (k-thread-1, section 2a "Threads"): a conversation the agent named, for one long topic. It belongs to no channel.
 * Its value is the key `thread:id:<n>` from its row id (k-spaceid-1), never its name: `coordinator/threads.ts` keeps the name.
 */
export type ThreadConv = `thread:${string}`;

/** The conversations: each has its own history, queue and busy state. */
export type Conv = OwnConv | ThreadConv;

/** A thread's key still starts with `thread:` (k-spaceid-1), so this test is unchanged. */
export const isThread = (conv: Conv): conv is ThreadConv => conv.startsWith("thread:");

export type EventKind =
  | "owner_said"
  | "agent_said"
  | "turn_failed"
  | "reset"
  | "command"
  | "note"
  | "task_state"
  | "task_progress"
  | "task_result"
  | "delivery"
  | "task_question"
  // k-self-1: the trigger of a turn the host started, with its text.
  | "wake"
  // k-noanswer-1: a voice client's report that it went to standby ({ cause: "idle" | "button" | "left" }).
  | "standby"
  // evo-0a: picked bots that were no longer members when their turn would start. The page shows it; no history reads it.
  | "member_unavailable"
  // evo-review-fixes: one routine change that took effect ({ id, space, change, revision }); conv NULL, no text. The page and no history read it.
  | "routine_change"
  // k-compact-1: the agent's summary of earlier lines of this conversation ({ text, through }).
  | "summary"
  // k-webui-genui-1: an inline widget the page renders ({ text, widget }); never in a model's history.
  | "widget";

/** One row to append: `conv` is NULL for a task row, `at` is epoch ms. */
export type JournalRow = {
  at: number;
  kind: EventKind;
  conv: Conv | null;
  task?: string;
  payload: Record<string, unknown>;
};

/** One row read back, its payload parsed. */
export type JournalEvent = {
  seq: number;
  at: number;
  kind: EventKind;
  conv: Conv | null;
  task: string | null;
  payload: Record<string, unknown>;
};

/** A line of another conversation (`others`): who said it and the text, cut; `speaker` is the bot an `agent_said` row names (k-bot-1). */
export type OtherLine = { seq: number; at: number; conv: Conv; kind: EventKind; text: string; speaker?: string };

type StoredRow = { seq: number; at: number; kind: EventKind; conv: Conv | null; task: string | null; payload: string };

/** The kinds the record of other conversations shows (design 6.1 part 4). */
const OTHER_KINDS = ["owner_said", "agent_said", "command", "note"] as const;

/** At most this many newest lines of one thread reach an owner or `self` turn's `others` (k-otherscope-1). */
export const OTHERS_PER_THREAD_CAP = 2;

/** At most this many thread lines in all reach an owner or `self` turn's `others` (k-otherscope-1). */
export const OTHERS_THREADS_MAX = 4;

/** The kinds a conversation's history and `pending` read carry (k-compact-1). */
export const HISTORY_KINDS = ["owner_said", "agent_said", "wake"] as const;

/** The kinds a read of a conversation's lines returns (k-convread-1, k-compact-1, section 2a). */
export const LINE_KINDS = ["owner_said", "agent_said", "wake", "note", "command", "summary"] as const;

/** The kinds the page's read carries: `LINE_KINDS` and the rows only the owner reads, never the model (evo-0a). */
export const PAGE_LINE_KINDS = [...LINE_KINDS, "member_unavailable", "widget"] as const;

/** One point of an inline chart (k-webui-genui-1). */
export type ChartPoint = { label: string; value: number };

/** What a `widget` row carries for the page (k-webui-genui-1): a sandboxed HTML fragment or a native chart. */
export type ChatWidget =
  | { kind: "html"; title: string; description?: string; html: string }
  | { kind: "chart"; chartType: "bar" | "pie" | "line"; title: string; description?: string; data: ChartPoint[] };

/** What a `member_unavailable` row says besides its text (evo-0a): the owner's line, the names, why, and whether the butler answered instead. */
export type MemberUnavailable = { replyTo: number; names: string[]; reason: "not_member" | "deleted"; fallbackButler: boolean };

/** One line of a `lines` read: the row's place, time and kind, its text as `saidText` reads it, the characters a cut left out, the bot an `agent_said` row names (k-bot-1), a `member_unavailable` row's facts, and the page's own id of an `owner_said` row it sent (k-webuiledger-1). */
export type ConversationLine = { seq: number; at: number; kind: (typeof PAGE_LINE_KINDS)[number]; text: string; missing: number; through?: number; speaker?: string; unavailable?: MemberUnavailable; clientMsgId?: string; widget?: ChatWidget };

/** The page's own id of an `owner_said` row (k-webuiledger-1), as a field to spread: none for any other row. */
const clientMsgIdOf = (event: Pick<JournalEvent, "kind" | "payload">): { clientMsgId?: string } =>
  event.kind === "owner_said" && typeof event.payload.clientMsgId === "string" ? { clientMsgId: event.payload.clientMsgId } : {};

/** A `widget` row's widget (k-webui-genui-1), as a field to spread: none for any other kind. */
const widgetOf = (event: Pick<JournalEvent, "kind" | "payload">): { widget?: ChatWidget } =>
  // A boundary: the payload is the journal's own JSON, written whole by `agent/genui-tools.ts`.
  event.kind === "widget" && typeof event.payload.widget === "object" && event.payload.widget !== null ? { widget: event.payload.widget as ChatWidget } : {};

/** A `member_unavailable` row's facts, as a field to spread: none for any other kind. */
const unavailableOf = (event: Pick<JournalEvent, "kind" | "payload">): { unavailable?: MemberUnavailable } => {
  if (event.kind !== "member_unavailable") return {};
  // A boundary: the payload is the journal's own JSON, written whole by `coordinator/picked-members.ts`.
  const { replyTo, names, reason, fallbackButler } = event.payload as MemberUnavailable;
  return { unavailable: { replyTo, names, reason, fallbackButler } };
};

/** Summary and pending-line facts of a conversation above its floor (k-compact-1). */
export type PendingLines = {
  through: number | undefined;
  first: number | undefined;
  last: number | undefined;
  lines: number;
  chars: number;
  lastAt: number | undefined;
};

/** Writes one row inside the caller's transaction and returns its `seq`. */
export async function append(tx: SqliteExecutor, row: JournalRow): Promise<number> {
  const inserted = await tx.get<{ seq: number }>(
    "INSERT INTO ha_events (at, kind, conv, task, payload) VALUES (?, ?, ?, ?, ?) RETURNING seq",
    row.at,
    row.kind,
    row.conv,
    row.task ?? null,
    JSON.stringify(row.payload),
  );
  if (inserted === undefined) throw new Error("ha_events insert returned no seq");
  return inserted.seq;
}

/** A task row's text and question are cut here. */
const TASK_TEXT_CUT = 2000;

/**
 * The row of one recorded task event (`agent/tasks.ts` `record`): a result, a progress line, a
 * question or approval request, or any other event that moved the task to `moved`; undefined for
 * an event the journal does not show.
 */
export function taskJournalRow(taskId: string, at: number, event: TaskEvent, moved: string | undefined): JournalRow | undefined {
  const kind: EventKind | undefined = event.type === "result"
    ? "task_result"
    : event.type === "progress" || event.type === "finding"
      ? "task_progress"
      : event.type === "question" || event.type === "approval_request"
        ? "task_question"
        : moved === undefined ? undefined : "task_state";
  if (kind === undefined) return undefined;
  const payload: Record<string, unknown> = {
    ...event,
    ...("text" in event ? { text: event.text.slice(0, TASK_TEXT_CUT) } : {}),
    ...("question" in event ? { question: event.question.slice(0, TASK_TEXT_CUT) } : {}),
    ...(moved === undefined ? {} : { state: moved }),
  };
  return { at, kind, conv: null, task: taskId, payload };
}

const parsed = (row: StoredRow): JournalEvent => ({
  ...row,
  payload: JSON.parse(row.payload) as Record<string, unknown>,
});

/**
 * The said text of a row: the owner's `text`, the agent's `full` (or what the owner heard of a spoken reply
 * that was cut, design 6.1 part 3, or not spoken yet, k-cutwork-1), a command's `fact` (k-cmd-1), a note's or a wake's `text`.
 */
export const saidText = (event: Pick<JournalEvent, "kind" | "payload">): string => {
  const { payload } = event;
  const agent = (payload.interrupted === true || payload.unspoken === true) && typeof payload.heard === "string" ? payload.heard : payload.full;
  const value = event.kind === "agent_said" ? agent : event.kind === "command" ? payload.fact : payload.text;
  return typeof value === "string" ? value : "";
};

/** Leading prefix by which a model or host marks an intentionally silent voice reply. */
export const SILENT_MARKER = "[SILENT]";
/** The last sentence of a voice room's tag (`channels/voice/home-llm.ts`); the mouth's view leaves it out, because its marks say it (k-mouthroute-1). */
export const SILENT_SENDS_NOTHING = `A reply that is empty or starts with ${SILENT_MARKER} sends nothing.`;
export const isSilentReply = (text: string): boolean => text.trim() === "" || text.trimStart().startsWith(SILENT_MARKER);

/** The bot that wrote an `agent_said` row (k-bot-1), as a field to spread: none for the butler's row or any other kind. */
export const speakerOf = (event: Pick<JournalEvent, "kind" | "payload">): { speaker?: string } =>
  event.kind === "agent_said" && typeof event.payload.speaker === "string" ? { speaker: event.payload.speaker } : {};

/** Floor state of a conversation (k-compact-1): newest `reset` seq, newest `summary` above it, and the greater of `reset` and `through`. */
export async function readFloor(
  executor: SqliteExecutor,
  conv: Conv,
): Promise<{ reset: number; summary: JournalEvent | undefined; through: number | undefined; floor: number }> {
  const resetRow = await executor.get<{ seq: number | null }>(
    "SELECT MAX(seq) AS seq FROM ha_events WHERE conv = ? AND kind = 'reset'",
    conv,
  );
  const reset = resetRow?.seq ?? 0;
  const summaryRow = await executor.get<StoredRow>(
    "SELECT * FROM ha_events WHERE conv = ? AND kind = 'summary' AND seq > ? ORDER BY seq DESC LIMIT 1",
    conv,
    reset,
  );
  const summary = summaryRow === undefined ? undefined : parsed(summaryRow);
  const through = summary !== undefined && typeof summary.payload.through === "number" ? summary.payload.through : undefined;
  return { reset, summary, through, floor: Math.max(reset, through ?? 0) };
}

/** Pending lines of `HISTORY_KINDS` above the conversation's floor, measured by `saidText` (k-compact-1). */
export async function readPending(executor: SqliteExecutor, conv: Conv): Promise<PendingLines> {
  const { through, floor } = await readFloor(executor, conv);
  const rows = await executor.all<StoredRow>(
    `SELECT * FROM ha_events WHERE conv = ? AND kind IN (${HISTORY_KINDS.map(() => "?").join(", ")}) AND seq > ? ORDER BY seq ASC`,
    conv,
    ...HISTORY_KINDS,
    floor,
  );
  const chars = rows.reduce((sum, row) => sum + saidText(parsed(row)).length, 0);
  return {
    through,
    first: rows[0]?.seq,
    last: rows.at(-1)?.seq,
    lines: rows.length,
    chars,
    lastAt: rows.at(-1)?.at,
  };
}

export type Journal = ReturnType<typeof createJournal>;

/** A re-anchored history window leaves one over this many parts of the room the summary leaves free for new lines (k-cachewindow-1). */
export const HISTORY_STEPS = 4;

export function createJournal(database: SqliteDatabase, now: () => number = () => Date.now(), oneMind: () => boolean = () => false) {
  /** The characters a row takes of its window, at least one; with two minds (`oneMind` is the live switch) a voice window counts its `[unheard]` lines (k-cutwork-1). */
  const costOf = (conv: Conv, marked = twoMinds(conv, oneMind())) => (event: JournalEvent): number => Math.max(1, shownChars(event, marked));
  /**
   * The seq of each history window's first row, keyed by budget and conversation; a restart starts with none
   * (k-cachewindow-1). Each budget of a conversation keeps its own head, so a shorter window never moves a
   * longer one's (k-histmind-1).
   */
  const anchors = new Map<string, number>();
  /**
   * A voice room's heard text that came before its row (d-issues-2, #135), keyed by `JSON.stringify([conv, replyTo])`:
   * that conversation's next `agent_said` row of that `reply_to` is written with it, as `heard`'s UPDATE would have set it.
   */
  const early = new Map<string, string>();
  return {
    /** One row in a transaction of its own; `at` is now. */
    add: (row: Omit<JournalRow, "at">): Promise<number> =>
      database.transaction((tx) => {
        if (row.kind === "agent_said" && row.conv !== null && typeof row.payload.reply_to === "number") {
          const key = JSON.stringify([row.conv, row.payload.reply_to]);
          const kept = early.get(key);
          if (kept !== undefined) {
            early.delete(key);
            return append(tx, { ...row, payload: { ...row.payload, heard: kept, interrupted: true }, at: now() });
          }
        }
        return append(tx, { ...row, at: now() });
      }),

    /**
     * What the owner heard of a cut spoken reply goes into its `agent_said` row. Beside `settleHeard` (`heard.ts`) this
     * is the one place a written row is changed: the turn writes the row when its text ends, and the owner can
     * cut the speech after that (k-voicebusy-1). No row for `replyTo` yet: the text is kept for that
     * conversation's next `agent_said` row of that `reply_to` (d-issues-2).
     */
    async heard(conv: Conv, replyTo: number, heard: string): Promise<void> {
      await database.transaction(async (tx) => {
        const changed = await tx.runCounted(
          `UPDATE ha_events SET payload = json_set(payload, '$.heard', ?, '$.interrupted', json('true'))
            WHERE conv = ? AND kind = 'agent_said' AND json_extract(payload, '$.reply_to') = ?`,
          heard,
          conv,
          replyTo,
        );
        if (changed === 0) early.set(JSON.stringify([conv, replyTo]), heard);
      });
    },

    /**
     * The conversation's newest `summary` after its newest `reset`, then `owner_said`, `agent_said`
     * and `wake` rows above the floor (`max(reset, summary.through)`), oldest first, never more than
     * what remains of `budgetChars` after the summary's text. The window's first row stays put until
     * the rows after it no longer fit, then moves forward to free a quarter of the budget, so two
     * turns share one prompt prefix that a provider can serve from its cache (k-cachewindow-1). Each budget
     * of a conversation keeps its own head, so a shorter window never moves a longer one's (k-histmind-1).
     */
    async history(conv: Conv, budgetChars: number, one: boolean = oneMind()): Promise<JournalEvent[]> {
      const key = `${budgetChars}:${conv}`;
      const { summary, floor } = await readFloor(database, conv);
      const remaining = summary === undefined ? budgetChars : budgetChars - saidText(summary).length;
      const lead = summary === undefined ? [] : [summary];
      if (remaining <= 0) return lead;
      const kindMarks = HISTORY_KINDS.map(() => "?").join(", ");
      const cost = costOf(conv, twoMinds(conv, one)); // `one`: the mode of a voice wake, which outlives the live switch (k-cutwork-1).
      const anchor = anchors.get(key);
      if (anchor !== undefined && anchor > floor) {
        // A row is at least one character, so more than `remaining` rows never fit.
        const fromAnchor = await database.all<StoredRow>(
          `SELECT * FROM ha_events
            WHERE conv = ? AND kind IN (${kindMarks}) AND seq >= ?
            ORDER BY seq ASC LIMIT ?`,
          conv,
          ...HISTORY_KINDS,
          anchor,
          remaining + 1,
        );
        const events = fromAnchor.map(parsed);
        if (events.reduce((sum, event) => sum + cost(event), 0) <= remaining) return [...lead, ...events];
      }
      const newest = (await database.all<StoredRow>(
        `SELECT * FROM ha_events
          WHERE conv = ? AND kind IN (${kindMarks}) AND seq > ?
          ORDER BY seq DESC LIMIT ?`,
        conv,
        ...HISTORY_KINDS,
        floor,
        remaining,
      )).map(parsed);
      const fit = (room: number): JournalEvent[] => {
        const kept: JournalEvent[] = [];
        let used = 0;
        for (const event of newest) {
          used += cost(event);
          if (used > room) break;
          kept.push(event);
        }
        return kept;
      };
      const stepped = fit(remaining - Math.floor(remaining / HISTORY_STEPS));
      const window = (stepped.length > 0 ? stepped : fit(remaining)).reverse();
      if (window.length > 0) anchors.set(key, window[0].seq);
      else anchors.delete(key);
      return [...lead, ...window];
    },

    /** What `history(conv, budgetChars)` would return now, with its facts; it never moves the head (k-history-view-1). */
    peekHistory: (conv: Conv, budgetChars: number): Promise<HistoryWindowView> =>
      inspectHistoryWindow(database, conv, budgetChars, anchors.get(`${budgetChars}:${conv}`), twoMinds(conv, oneMind())),

    /** Pending lines of `HISTORY_KINDS` above the conversation's floor (k-compact-1). */
    pending: (conv: Conv): Promise<PendingLines> => readPending(database, conv),

    /** Newest `HISTORY_KINDS` row of `conv` regardless of floor, or `undefined` when it has none (k-idle-1). */
    newest: (conv: Conv): Promise<{ seq: number; at: number } | undefined> =>
      database.get<{ seq: number; at: number }>(
        `SELECT seq, at FROM ha_events WHERE conv = ? AND kind IN (${HISTORY_KINDS.map(() => "?").join(", ")}) ORDER BY seq DESC LIMIT 1`,
        conv,
        ...HISTORY_KINDS,
      ),

    /**
     * The newest `n` said, command and note rows of the other conversations, text cut to `cut`,
     * oldest first (k-otherscope-1). A thread turn reads only the conversations that are not threads.
     * An owner or `self` turn also reads thread rows, at most `OTHERS_PER_THREAD_CAP` per thread and
     * `OTHERS_THREADS_MAX` in all, so thread traffic never takes more than those slots of `n`.
     * A row whose text is empty (a trigger k-deliver-1 wrote as `note`) is left out; the text is
     * read as `saidText` reads it.
     */
    async others(conv: Conv, n: number, cut: number): Promise<OtherLine[]> {
      if (n <= 0) return [];
      const scope = `conv IS NOT NULL AND conv != ? AND kind IN (${OTHER_KINDS.map(() => "?").join(", ")}) AND ${SAID_SQL} != ''`;
      const plain = await database.all<StoredRow>(
        `SELECT * FROM ha_events WHERE ${scope} AND conv NOT LIKE 'thread:%' ORDER BY seq DESC LIMIT ?`,
        conv,
        ...OTHER_KINDS,
        n,
      );
      const threaded = isThread(conv) ? [] : await database.all<StoredRow>(
        `SELECT seq, at, kind, conv, task, payload FROM (
            SELECT *, ROW_NUMBER() OVER (PARTITION BY conv ORDER BY seq DESC) AS rn
              FROM ha_events WHERE ${scope} AND conv LIKE 'thread:%')
          WHERE rn <= ? ORDER BY seq DESC LIMIT ?`,
        conv,
        ...OTHER_KINDS,
        OTHERS_PER_THREAD_CAP,
        Math.min(OTHERS_THREADS_MAX, n),
      );
      // The newest `n` of both: at most `OTHERS_THREADS_MAX` are thread rows, so the rest stay for the others.
      const rows = [...plain, ...threaded].sort((a, b) => b.seq - a.seq).slice(0, n);
      return rows.reverse().map((row) => {
        const event = parsed(row);
        return { seq: row.seq, at: row.at, conv: row.conv ?? conv, kind: row.kind, text: saidText(event).slice(0, cut), ...speakerOf(event) };
      });
    },

    /**
     * The lines of one conversation (k-convread-1): the `kinds` asked, `LINE_KINDS` unless the page asks its
     * own, rows whose `saidText` is empty left out. With `after` the rows after that seq, oldest first; otherwise the rows before
     * `before` (or every row), newest first, and whole rows only while their text fits `chars`; the
     * kept rows are returned oldest first, a first row alone longer than `chars` cut with the count
     * in `missing`. `older` and `newer` say whether a row of these kinds exists on each side of the
     * window; with no row returned, the position itself is the boundary. Bounded by `LIMIT` as
     * `history` bounds its own, on the index `ha_events_conv`.
     */
    async lines(
      conv: Conv,
      position: { before?: number; after?: number } = {},
      chars: number,
      kinds: readonly EventKind[] = LINE_KINDS,
      scrub: (text: string) => string = (text) => text, // Runs on the whole text, before any cut (k-archive-read-1).
    ): Promise<{ rows: ConversationLine[]; older: boolean; newer: boolean }> {
      const marks = kinds.map(() => "?").join(", ");
      const { before, after } = position;
      // The same emptiness filter `others` uses, so the `LIMIT` does not end on empty rows.
      const fetched = await database.all<StoredRow>(
        `SELECT * FROM ha_events
          WHERE conv = ? AND kind IN (${marks}) AND ${SAID_SQL} != ''
            ${after !== undefined ? "AND seq > ?" : before !== undefined ? "AND seq < ?" : ""}
          ORDER BY seq ${after !== undefined ? "ASC" : "DESC"} LIMIT ?`,
        ...(after !== undefined ? [conv, ...kinds, after, chars] : before !== undefined ? [conv, ...kinds, before, chars] : [conv, ...kinds, chars]),
      );
      const kept: ConversationLine[] = [];
      let used = 0;
      // The budget follows the taking order: oldest first with `after`, newest first otherwise.
      for (const row of fetched) {
        const event = parsed(row);
        const text = scrub(saidText(event));
        if (text === "") continue;
        // A summary carries its `through`, a bot's reply its speaker (k-bot-1), an undelivered pick its names, a page send its id.
        const named = row.kind === "summary" && typeof event.payload.through === "number" ? { through: event.payload.through } : { ...speakerOf(event), ...unavailableOf(event), ...clientMsgIdOf(event), ...widgetOf(event) };
        if (kept.length === 0 && text.length > chars) {
          kept.push({ seq: row.seq, at: row.at, kind: row.kind as ConversationLine["kind"], text: text.slice(0, chars), missing: text.length - chars, ...named });
          break;
        }
        if (used + text.length > chars) break;
        kept.push({ seq: row.seq, at: row.at, kind: row.kind as ConversationLine["kind"], text, missing: 0, ...named });
        used += text.length;
      }
      if (after === undefined) kept.reverse();
      const side = async (comparison: string, seq: number): Promise<boolean> =>
        (await database.get<StoredRow>(
          `SELECT * FROM ha_events WHERE conv = ? AND kind IN (${marks}) AND seq ${comparison} ? LIMIT 1`,
          conv, ...kinds, seq,
        )) !== undefined;
      const first = kept[0]?.seq;
      const last = kept.at(-1)?.seq;
      return {
        rows: kept,
        older: first !== undefined ? await side("<", first) : after !== undefined ? await side("<=", after) : false,
        newer: last !== undefined ? await side(">", last) : before !== undefined ? await side(">=", before) : false,
      };
    },

    /**
     * The task rows written after the conversation's newest `agent_said` that is not the mouth's,
     * oldest first: a brain turn sees the task rows its mouth saw (k-mind-1).
     */
    async since(conv: Conv): Promise<JournalEvent[]> {
      const rows = await database.all<StoredRow>(
        `SELECT * FROM ha_events
          WHERE conv IS NULL AND kind != 'routine_change'
            AND seq > COALESCE((SELECT MAX(seq) FROM ha_events WHERE conv = ? AND kind = 'agent_said' AND json_extract(payload, '$.mind') IS NOT 'mouth'), 0)
          ORDER BY seq`,
        conv,
      );
      return rows.map(parsed);
    },
  };
}
