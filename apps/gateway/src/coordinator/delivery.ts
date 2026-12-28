// Delivery of the coordinator's inputs (k-deliver-1, k-self-1): selects pending outbox rows, their
// target conversation and quiet-hour release, then records told and `delivery` together. A row is an
// input to the conversation it names (`conv`): a note, an input to `self`, a task result or reminder
// the old path handed to the phone (`toPhone`), or a task result whose task has `conv`. Intake alone
// calls the controller; its wake callback uses this module's row preparation and channel sends; a
// turn in `self`, or in a thread no channel carries (k-thread-1), sends nothing. The no-answer move is `no-answer.ts`.
// Caller: run.ts. Tests replace the clock, timers and ports, with the real notifier and database.

import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import type { Notification, StartedVia } from "../types";
import type { Notifier, StoredNotification } from "../reach/notify";
import { quietEnd, sendsAtNight, type QuietHours } from "../reach/quiet";
import type { NightFacts } from "../reach/night-send";
import { wakeInput, type WakeEvent } from "../controller/context";
import { namedFiles } from "../agent/deliverables";
import { append, isSilentReply, isThread, saidText, SILENT_MARKER, type Conv, type Journal, type OwnConv, type ThreadConv } from "./journal";
import type { Intake, WakeHold, WakeTalk } from "./intake";
import { moveIfMissed, spokenOf } from "./no-answer";
import { createStandby } from "./delivery-standby";
import { createDeliveryRoutine, runSelfRows } from "./delivery-routine";
import type { Threads } from "./threads";
import { readThinkFacts } from "./think-facts";
import { isStaleNote } from "./post-note";

export type StandbyCause = "idle" | "button" | "left";

/** Design K5; the kinds with `passesQuiet` are the ones this delivery loop can hold or release. */
export const DELIVERY_TIERS = {
  completed: { tier: "wake", passesQuiet: false },
  failed: { tier: "wake", passesQuiet: false },
  question: { tier: "wake", passesQuiet: true },
  approval_needed: { tier: "wake", passesQuiet: true },
  reminder: { tier: "wake", passesQuiet: true },
  note: { tier: "wake", passesQuiet: false },
  self_input: { tier: "wake", passesQuiet: true },
  finding: { tier: "wake", passesQuiet: false },
  think: { tier: "wake", passesQuiet: true },
  progress: { tier: "silent" },
  steer_applied: { tier: "silent" },
  cancel_confirmed: { tier: "silent" },
} as const;

/** The trigger text a `wake` journal row keeps (k-self-1). */
export const WAKE_TEXT_CUT = 2000;

/** The owner's five-minute window for recent speech on voice or recent words in `chat` (k-present-1, k-pagemain-1). */
const PRESENT_MS = 5 * 60_000;

/** The send failure when a wake's channel has lost its port. */
const NO_PORT = "no port";

/** The host's line under a note the owner wrote after (d-notestale-1): its words were not sent. */
const STALE_NOTE = "[event] This note was not sent: the owner wrote here after you wrote it.";

/**
 * A present channel's transport, unthreaded; Telegram's existing send satisfies it. `cut: true` means
 * the owner cut this speech: a voice port alone returns it (k-voicebusy-1), with the part of `text`
 * the played seconds cover when it can measure it (d-heardpart-1).
 */
export type DeliveryPort = { send(text: string, meta?: { seq: number }): Promise<{ ok: true; cut?: boolean; heard?: string } | { ok: false; reason: string }> };

export type DeliveryDeps = {
  database: SqliteDatabase;
  notifier: Pick<Notifier, "list" | "get">;
  journal: Pick<Journal, "add" | "heard">;
  wake: Intake["wake"];
  oneMind?(): boolean;
  ports: Partial<Record<OwnConv, DeliveryPort>> & { telegram: DeliveryPort; thread?(conv: ThreadConv): DeliveryPort | undefined };
  quiet(): QuietHours;
  /** Space names for a bound routine's reckoning (evo-c1); absent, its key is stated instead. */
  threads?: Pick<Threads, "label">;
  nightFacts(notification: Notification): Promise<NightFacts>;
  now(): number;
  setTimer?(callback: () => void, ms: number): unknown;
  clearTimer?(handle: unknown): void;
  onStage(stage: string, fields?: Record<string, unknown>): void;
};

/** `named`: the row names a conversation of its own (a note, a reminder's `to`); a task's end takes the task's conv and is never named. */
type Origin = { conv: Conv; named: boolean; title: string | null };
/** These are the notifier's two waiting states; told, merged and expired rows never enter intake. */
const PENDING = new Set(["pending", "queued_quiet"]);
/** A row in one of these states was told or replaced: `toPhone` leaves it as it is. */
const TOLD = new Set(["acknowledged", "merged", "expired", "escalated"]);

const isTaskEnd = (kind: Notification["kind"]): kind is "completed" | "failed" => kind === "completed" || kind === "failed";
/** A task's end, or a finding it reported while it ran (k-finding-1): both take the task's `conv` and `title`. */
const isTaskRow = (kind: Notification["kind"]): boolean => isTaskEnd(kind) || kind === "finding";

export function createDelivery(deps: DeliveryDeps) {
  const setTimer = deps.setTimer ?? ((callback: () => void, ms: number) => setTimeout(callback, ms));
  const clearTimer = deps.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  let timer: unknown;
  let stopped = false;
  let started = false;
  let ready: Promise<void> | undefined;
  /** The rows of the `self` turn in flight; intake runs one `self` turn at a time. */
  let selfRows: StoredNotification[] | undefined;
  /**
   * The rows a pass is telling now: another pass skips them, so a row is told in one conversation at a
   * time (d-tellonce-1). The process is the one gateway, so memory is enough: after a restart nothing is
   * in flight.
   */
  const telling = new Set<string>();
  const { standby, recheck } = createStandby({
    database: deps.database, now: deps.now, onStage: deps.onStage, take: () => take(),
  });
  const routineRunner = createDeliveryRoutine({
    database: deps.database,
    ...(deps.threads === undefined ? {} : { label: deps.threads.label }),
    now: deps.now,
    timeZone: () => deps.quiet().timeZone,
    onStage: deps.onStage,
  });

  /** The one rule (item 4): the row's own `conv`, else a task result's task `conv`. */
  async function origin(notification: Notification & { conv?: Conv }): Promise<Origin | undefined> {
    const task = isTaskRow(notification.kind)
      ? await deps.database.get<{ conv: Conv | null; title: string | null }>(
        "SELECT conv, title FROM ha_tasks WHERE id = ?", notification.taskId,
      )
      : undefined;
    const conv = notification.conv ?? task?.conv ?? undefined;
    return conv === undefined ? undefined : { conv, named: notification.conv !== undefined, title: task?.title ?? null };
  }

  /**
   * The owner is at `conv` when the owner or the agent spoke there inside `PRESENT_MS` (k-present-1):
   * `self`, `telegram` and a thread are always present, a conversation with no port never is, and a row that
   * names its own conversation skips the window. An `owner_said` row counts, as does an `agent_said`
   * row with audible words on voice or said text in `chat`. Silence leaves the window as it was.
   */
  async function present(conv: Conv, named: boolean): Promise<boolean> {
    if (conv === "self" || conv === "telegram" || isThread(conv)) return true;
    if (deps.ports[conv] === undefined) return false;
    if (named) return true;
    const since = deps.now() - PRESENT_MS;
    const rows = await deps.database.all<{ at: number; kind: "owner_said" | "agent_said"; payload: string }>(
      "SELECT at, kind, payload FROM ha_events WHERE conv = ? AND kind IN ('owner_said', 'agent_said') ORDER BY seq DESC",
      conv,
    );
    for (const row of rows) {
      // Rows are read newest first, so the first row older than the window ends the search.
      if (row.at < since) return false;
      if (row.kind === "owner_said") return true;
      const payload = JSON.parse(row.payload) as Record<string, unknown>;
      const text = conv === "chat" ? saidText({ kind: row.kind, payload }) : payload.heard;
      if (typeof text === "string" && !isSilentReply(text)) return true;
    }
    return false;
  }

  async function target(from: Origin): Promise<Conv> {
    if (await present(from.conv, from.named)) return from.conv;
    const last = await deps.database.get<{ conv: Conv }>(
      // A thread never takes another conversation's result (k-thread-1): the owner's last main one (a key still starts with thread:, k-spaceid-1).
      "SELECT conv FROM ha_events WHERE kind = 'owner_said' AND conv IS NOT NULL AND conv NOT LIKE 'thread:%' ORDER BY seq DESC LIMIT 1",
    );
    return last !== undefined && (await present(last.conv, false)) ? last.conv : "telegram";
  }

  function hold(at: number): void {
    if (timer !== undefined || stopped) return;
    const end = quietEnd(at, deps.quiet());
    if (end === undefined) return;
    timer = setTimer(() => {
      timer = undefined;
      void take().catch(() => deps.onStage("delivery_failed"));
    }, end - at);
  }

  /** A new row, an owner turn ending, or startup reconsiders every pending moved row. */
  async function take(): Promise<void> {
    if (stopped || !started) return;
    const rows = await deps.notifier.list();
    await ready;
    if (stopped || !started) return;
    const groups = new Map<Conv, string[]>();
    for (const row of rows) {
      if (!PENDING.has(row.status)) continue;
      const from = await origin(row);
      if (from === undefined) continue;
      const conv = await target(from);
      const ids = groups.get(conv) ?? [];
      ids.push(row.id);
      groups.set(conv, ids);
    }
    await Promise.all([...groups].map(([conv, ids]) => deps.wake(conv, ids)));
  }

  async function baseEventOf(row: StoredNotification, from: Origin, targetConv: Conv): Promise<WakeEvent | undefined> {
    if (isTaskEnd(row.kind)) {
      const files = await deps.database.all<{ url: string }>(
        "SELECT url FROM ha_artifacts WHERE task = ? ORDER BY created_at, rowid", row.taskId,
      );
      return { taskId: row.taskId, title: from.title, kind: row.kind, at: row.createdAt, text: row.text, files: files.map((file) => file.url), named: await namedFiles(deps.database, row.taskId) };
    }
    if (row.kind === "finding") return { kind: "finding", taskId: row.taskId, title: from.title, at: row.createdAt, text: row.text };
    if (row.kind === "think") {
      // Source owner time, originating mouth reply, and any newer sent model wake (k-mind-1, owner 2026-12-09).
      const facts = await readThinkFacts(deps.database, row.taskId, targetConv);
      return { kind: "think", at: row.createdAt, text: row.text, ...(row.tone === undefined ? {} : { tone: row.tone }), ...facts };
    }
    if (row.kind === "reminder" || row.kind === "note" || row.kind === "self_input") return { kind: row.kind, at: row.createdAt, text: row.text };
    return undefined;
  }

  /** The row's event: a task's end with its title, its files and the files its executor named (checked, none sent yet), else the row's own text. */
  async function eventOf(row: StoredNotification, from: Origin, targetConv: Conv): Promise<WakeEvent | undefined> {
    const base = await baseEventOf(row, from, targetConv);
    if (base === undefined) return undefined;
    const spoken = await spokenOf(deps.database, row.id);
    return spoken === undefined ? base : { ...base, spoken };
  }

  /** A row whose target is `self` is never held; any other follows its kind and the night rule. */
  async function held(row: StoredNotification, conv: Conv, at: number): Promise<boolean> {
    if (conv === "self") return false;
    const tier = DELIVERY_TIERS[row.kind];
    if ("passesQuiet" in tier && tier.passesQuiet) return false;
    return quietEnd(at, deps.quiet()) !== undefined && !sendsAtNight(at, deps.quiet(), await deps.nightFacts(row));
  }

  /**
   * Each segment takes the conversation with `hold` before its send and gives it back when the send
   * settles (k-mind-1 item c); the model's stream is read on while a segment waits. A cut segment
   * stops the brain at once and marks its row with what was heard before it (item d). True when the
   * wake ended cut (d-notesay-1).
   *
   * A row is told in one conversation at a time (d-tellonce-1): the pass skips a row another pass is
   * telling, and a row whose rule now names another conversation, which it leaves pending and gives to
   * `take()`. A failed send can outlive the loss of its port, so record why it failed before
   * releasing claims and taking the rows again.
   */
  async function pass(conv: Conv, rowIds: string[], talk: WakeTalk, holdSlot: WakeHold, options: { staleNotes?: boolean; literalTalk?: boolean; textOf?: ReadonlyMap<string, string> } = {}): Promise<boolean> {
    const rows: StoredNotification[] = [];
    const events: WakeEvent[] = [];
    const claimed: string[] = [];
    const own = conv === "self";
    const port = () => (isThread(conv) ? deps.ports.thread?.(conv) : own ? undefined : deps.ports[conv]);
    let lostPort = false;
    try {
      let elsewhere = false;
      for (const id of rowIds) {
        const row = await deps.notifier.get(id);
        if (row === undefined || !PENDING.has(row.status) || telling.has(id)) continue;
        const from = await origin(row);
        if (from === undefined) continue;
        // The rule's answer when the telling starts: a row it names elsewhere is that conversation's.
        if ((await target(from)) !== conv) {
          elsewhere = true;
          continue;
        }
        const found = await eventOf(row, from, conv);
        if (found === undefined) continue;
        // A fresh space routine's turn states the reckoning's facts in place of the fired text (evo-c1).
        const stated = options.textOf?.get(id);
        const event = stated !== undefined
          ? { ...found, text: stated }
          : options.staleNotes === true && found.kind === "note" ? { ...found, text: `${found.text}\n${STALE_NOTE}` } : found;
        const at = deps.now();
        if (await held(row, conv, at)) {
          hold(at);
          continue;
        }
        // Checked and claimed in one synchronous step: another pass may have claimed it while this one awaited.
        if (telling.has(id)) continue;
        telling.add(id);
        claimed.push(id);
        rows.push(row);
        events.push(event);
      }
      if (elsewhere) void take().catch(() => deps.onStage("delivery_failed"));
      if (rows.length === 0) return false;
      events.sort((a, b) => a.at - b.at);
      rows.sort((a, b) => a.createdAt - b.createdAt);
      const text = wakeInput(conv, events, deps.quiet().timeZone, deps.oneMind?.() === true);
      // The trigger carries the largest count of its rows (k-hop-1), so the turns it starts count
      // from there; a wake at 0 keeps today's payload, which no input reads beyond `rows` and `text`.
      const hop = Math.max(...rows.map((row) => row.hop));
      const seq = await deps.journal.add({
        kind: "wake",
        conv,
        payload: {
          rows: rows.map((row) => row.id),
          text: text.slice(0, WAKE_TEXT_CUT),
          ...(hop > 0 ? { hop } : {}),
          ...(options.literalTalk === true ? { literal: true } : {}),
        },
      });
      if (own) selfRows = rows;
      const kept = own || (isThread(conv) && port() === undefined);
      let full = "";
      let segment = "";
      let sending = Promise.resolve();
      let failure: Error | undefined;
      /** The owner cut this wake's speech: it is told, and no later segment is spoken (section 2a, "Results"). */
      let cut = false;
      let spoke: number | undefined;
      let spokeAt: number | undefined;
      let ended: number | undefined;
      /** The segments that played in full, as the turn wrote them, then the part the port reports the owner heard of a cut segment (k-mind-1 item d, d-heardpart-1). */
      let played = "";
      const sendSegment = (eof: boolean) => {
        const raw = segment;
        const said = raw.trim();
        if (kept || said === "" || isSilentReply(full)) { segment = ""; return; }
        // A model segment can end inside the marker. Keep its text until the next segment or EOF.
        if (!eof && SILENT_MARKER.startsWith(full.trimStart())) return;
        segment = "";
        sending = sending.then(async () => {
          if (failure !== undefined || cut) return;
          const slot = await holdSlot();
          // Read each time: the owner's words or `abort` can stop the brain while this segment holds the slot.
          const stopped = () => slot.controller?.signal.aborted === true;
          try {
            // The brain was stopped while it held the slot: nothing more is spoken.
            if (stopped()) {
              cut = true;
              return;
            }
            if (spoke === undefined) {
              const latest = await deps.database.get<{ seq: number }>("SELECT COALESCE(MAX(seq), 0) AS seq FROM ha_events");
              spoke = latest?.seq ?? 0;
              spokeAt = deps.now();
            }
            const channel = port();
            if (channel === undefined) throw new Error(NO_PORT);
            const result = await channel.send(said, { seq });
            if (!result.ok) throw new Error(result.reason);
            const done = await deps.database.get<{ seq: number }>("SELECT COALESCE(MAX(seq), 0) AS seq FROM ha_events");
            ended = done?.seq ?? 0;
            if (result.cut === true) {
              played += result.heard ?? "";
              cut = true;
              // The owner's next words may find no tail, so the cut stops the brain here: no later round runs.
              slot.controller?.abort();
              return;
            }
            played += raw;
            if (stopped()) cut = true;
          } finally {
            slot.release();
          }
        }).catch((error: unknown) => {
          failure = error instanceof Error ? error : new Error(String(error));
          lostPort ||= failure.message === NO_PORT || port() === undefined;
        });
      };
      try {
        for await (const delta of talk(seq, text, () => sendSegment(options.literalTalk === true))) {
          full += delta;
          segment += delta;
        }
        sendSegment(true);
      } catch (error) {
        lostPort ||= !kept && port() === undefined;
        throw error;
      } finally {
        // A partial model failure must settle sends before intake releases the conversation.
        await sending;
        if (own && selfRows === rows) selfRows = undefined;
      }
      if (failure !== undefined) throw failure;
      // The brain's row says what the owner heard, whether the turn or intake's wrapper wrote it (k-mind-1 item d).
      if (cut) await deps.journal.heard(conv, seq, played.trim());
      const outcome = kept ? "kept" : cut ? "cut" : isSilentReply(full) ? "silent" : "sent";
      if (outcome === "silent") deps.onStage("wake_silent", { conv, rows: rows.length });
      const spokeFields = spoke === undefined ? {} : { spoke, spoke_at: spokeAt };
      const moved = await deps.database.transaction(async (tx) => {
        let count = 0;
        for (const row of rows) {
          // Same told state as notifier.acknowledge; the journal row must commit with it.
          await tx.run("UPDATE ha_notifications SET status = 'acknowledged' WHERE id = ?", row.id);
          await append(tx, { at: deps.now(), kind: "delivery", conv, payload: { row: row.id, outcome, wake: seq, ...spokeFields } });
          if (outcome === "sent" && spoke !== undefined && spokeAt !== undefined && ended !== undefined) {
            count += await moveIfMissed(tx, conv, { row: row.id, wake: seq, spoke, spokeAt }, ended, () => deps.now(), row.kind);
          }
        }
        return count;
      });
      if (moved > 0) void take().catch(() => deps.onStage("delivery_failed"));
      return cut;
    } finally {
      for (const id of claimed) telling.delete(id);
      if (lostPort) void take().catch(() => deps.onStage("delivery_failed"));
    }
  }

  /**
   * The note pass's stream in place of a model's (d-notesay-1): each note of the wake, as its writer
   * wrote it in the journal row of kind `note` (`post-note.ts`), is one segment; then the agent's line
   * of `conv` holds them all. A second model turn re-decided these words and dropped 9 of 13.
   */
  const noteTalk = (conv: Conv): WakeTalk => async function* (seq, _text, onSegmentEnd) {
    const notes = await deps.database.all<{ text: string }>(
      `SELECT json_extract(note.payload, '$.text') AS text
         FROM ha_events AS wake, json_each(wake.payload, '$.rows') AS row
         JOIN ha_events AS note ON note.kind = 'note' AND json_extract(note.payload, '$.row') = row.value
        WHERE wake.seq = ? ORDER BY note.seq`,
      seq,
    );
    for (const note of notes) {
      yield note.text;
      onSegmentEnd();
    }
    const full = notes.map((note) => note.text).join("\n\n");
    await deps.journal.add({ kind: "agent_said", conv, payload: { reply_to: seq, full, heard: full, interrupted: false, mind: "brain" } });
    deps.onStage("note_said", { conv, rows: notes.length, chars: full.length });
  };

  /**
   * A note to page, device, telegram or chat is the agent's words for the owner (d-notesay-1): its rows are
   * delivered first with `noteTalk` and no model turn, then the batch's other rows run `talk` in a
   * pass of their own. A cut note ends the wake there: intake gives one wake one controller and the cut
   * stopped it, so the other rows stay pending for the next `take()`. `self` and threads run the whole
   * batch through `talk`. A note is stale when the owner wrote in `conv` after its writer's journal row
   * (d-notestale-1): its words may say the opposite of the answer he got, so it runs through `talk`
   * with the other rows and the host's `STALE_NOTE` line.
   */
  async function runWake(conv: Conv, rowIds: string[], talk: WakeTalk, holdSlot: WakeHold): Promise<void> {
    // A `self` batch splits (evo-c1): each space routine is reckoned and told, or stood down, in a
    // turn of its own before the unrelated rows run theirs; spaces have no timers of their own.
    if (conv === "self") {
      await runSelfRows(routineRunner, (id) => deps.notifier.get(id), rowIds,
        (id, text) => pass(conv, [id], talk, holdSlot, { textOf: new Map([[id, text]]) }),
        (ids) => pass(conv, ids, talk, holdSlot));
      return;
    }
    if (conv !== "page" && conv !== "device" && conv !== "telegram" && conv !== "chat") {
      await pass(conv, rowIds, talk, holdSlot);
      return;
    }
    const fresh = await Promise.all(rowIds.map(async (id) => (await deps.notifier.get(id))?.kind === "note" && !(await isStaleNote(deps.database, conv, id))));
    const notes = rowIds.filter((_, index) => fresh[index]);
    const others = rowIds.filter((_, index) => !fresh[index]);
    if (notes.length > 0 && (await pass(conv, notes, noteTalk(conv), holdSlot, { literalTalk: true }))) return;
    if (others.length > 0) await pass(conv, others, talk, holdSlot, { staleNotes: true });
  }

  /** How the `self` turn in flight began (item 10): its oldest row's timer, a task, else a wake. */
  function selfVia(): StartedVia {
    const oldest = selfRows?.[0];
    if (oldest?.kind === "self_input") return oldest.via ?? "wake";
    return oldest !== undefined && isTaskEnd(oldest.kind) ? "task" : "wake";
  }

  /**
   * The old path sends a task result or the owner's reminder to the phone (item 11): the row becomes
   * an input to the Telegram conversation, whose turn tells it. True when the row is the agent's to
   * tell now or was told already; false for any other row, which keeps the host's text.
   */
  async function toPhone(notification: Notification): Promise<boolean> {
    const mine = isTaskEnd(notification.kind) || (notification.kind === "reminder" && notification.taskId.startsWith("reminder:"));
    if (!mine) return false;
    const row = await deps.notifier.get(notification.id);
    if (row === undefined) return false;
    if (TOLD.has(row.status)) return true;
    await deps.database.run("UPDATE ha_notifications SET conv = 'telegram', status = 'pending' WHERE id = ?", row.id);
    void take().catch(() => deps.onStage("delivery_failed"));
    return true;
  }

  return {
    moved: async (notification: Notification): Promise<boolean> =>
      (await origin((await deps.notifier.get(notification.id)) ?? notification)) !== undefined,
    // Startup is gated until task and owner-message recovery have handed off their work; the wake
    // turns themselves run detached, so a slow model call never blocks the gateway's start.
    start(): void {
      started = true;
      ready = recheck();
      void take().catch(() => deps.onStage("delivery_failed"));
    },
    standby,
    take,
    runWake,
    selfVia,
    toPhone,
    stop(): void {
      stopped = true;
      if (timer !== undefined) clearTimer(timer);
      timer = undefined;
    },
  };
}
