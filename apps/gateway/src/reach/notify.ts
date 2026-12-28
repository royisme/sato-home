// Notifications as the durable contact record (`ha_notifications`, architecture 9 and 10): one row
// per result worth telling the owner, a priority, a merge per task, an expiry and the status
// machine `pending → speaking → waiting_ack → acknowledged`, plus `queued_quiet` at night.
// Caller: `agent/tasks.ts` `notify` (r-b swaps its inline insert for this) and `reach/contact.ts`
// (r-b, which speaks the rows and releases the quiet queue at 8:00).

import type { SqliteDatabase, SqliteExecutor } from "@earendil-works/pi-durable/storage/sqlite";
import type { Notification, RoutineNotificationMeta } from "../types";
import type { Conv } from "../coordinator/journal";
import { isQuiet, type QuietHours } from "./quiet";

/** How long a notification stays worth delivering (architecture 9: completion and approval stay). */
const TTL_MS = 24 * 60 * 60 * 1000;

/** The one kind that is never held back at night: it goes to Telegram at once (r-c). */
const APPROVAL: Notification["kind"] = "approval_needed";

/** A question is answered on the phone: its card went at once, so the night queue never holds it (s-ask-3). */
const QUESTION: Notification["kind"] = "question";

/** A reminder is not a task's result: it merges only with its own row (p-e). */
const REMINDER: Notification["kind"] = "reminder";
const FINDING: Notification["kind"] = "finding";
/** The owner's words given to the brain (k-mind-1): each row is told once, like a finding. */
const THINK: Notification["kind"] = "think";

export type NotificationStatus =
  | "pending"
  | "queued_quiet"
  | "speaking"
  | "waiting_ack"
  | "acknowledged"
  | "escalated"
  | "merged"
  | "expired";

/**
 * What a caller enqueues: the whole payload (its `id` is the row's) plus the queue's own decisions.
 * `priority` is the caller's place in the order (architecture 9: failure and approval 1, completion
 * 2); an approval may bring its request's deadline as `expiresAt`.
 */
export type NewNotification = Notification & {
  priority: number;
  /** An approval's own deadline from `ha_requests`; a day from the enqueue otherwise. */
  expiresAt?: number;
  /** The conversation the row is an input to (k-self-1); absent keeps the task's own. */
  conv?: Conv;
  /** The count of the chain the row belongs to (k-hop-1); absent means 0. */
  hop?: number;
};

/** Who caused a contact (architecture 9): the voice, a Telegram reply, a timer, the night queue, the scheduler. */
export type Initiator = "voice" | "telegram" | "proactive_timer" | "quiet_queue" | "scheduler";

/** A row of `ha_notifications`: the payload, the delivery state next to it. */
export type StoredNotification = Notification & {
  priority: number;
  status: NotificationStatus;
  /** Set on a row an enqueue merged into a newer one. */
  mergedInto?: string;
  attemptCount: number;
  nextRetryAt?: number;
  expiresAt?: number;
  /** Who caused the contact that speaks this row. */
  initiator?: Initiator;
  createdAt: number;
  /** When the row went to Telegram; set once, so a restart never sends it twice (r-c). */
  telegramSentAt?: number;
  /** The owner was told out loud that this row never reached them (r-c). */
  saidMissed: boolean;
  /** The conversation the row is an input to (k-self-1). */
  conv?: Conv;
  /** The count of the chain the row belongs to (k-hop-1): the turns it starts count from here. */
  hop: number;
};

export type NotifierOptions = {
  database: SqliteDatabase;
  /** Epoch milliseconds; a test pins the clock. */
  now(): number;
  /** `config.quietHours`: at night only an approval is pending at once. */
  quiet: QuietHours;
};

type Row = {
  id: string;
  task: string;
  revision: number;
  kind: string;
  priority: number;
  payload: string;
  status: string;
  merged_into: string | null;
  attempt_count: number;
  next_retry_at: number | null;
  expires_at: number | null;
  initiator: string | null;
  created_at: number;
  telegram_sent_at: number | null;
  said_missed: number;
  conv: string | null;
  hop: number;
};

export type Notifier = {
  /**
   * Write the row, merging a live row of the same task; returns the payload with its id. `executor`
   * keeps the write inside a caller's transaction: `reach/reminders.ts` marks a reminder fired and
   * enqueues its notification in one (p-e). Nested transactions on one database would deadlock, so
   * this seam exists rather than a second `enqueue` there.
   */
  enqueue(n: NewNotification, executor?: SqliteExecutor): Promise<Notification>;
  /** One row by its id; `undefined` when no row has that id. */
  get(id: string): Promise<StoredNotification | undefined>;
  /** The rows in written order, all of them or one status. */
  list(status?: NotificationStatus): Promise<StoredNotification[]>;
  /**
   * Record who caused this contact and when the next attempt is due: `at` is the deadline, `null` clears
   * it. The caller is `reach/contact.ts` (r-b) before it speaks and after a failed attempt.
   */
  scheduleRetry(id: string, at: number | null, initiator: Initiator): Promise<void>;
  markSpeaking(ids: string[]): Promise<void>;
  markWaitingAck(ids: string[]): Promise<void>;
  acknowledge(id: string): Promise<void>;
  /** An announcement that was interrupted, cancelled or never played: back to pending, one attempt more. */
  returnPending(ids: string[]): Promise<void>;
  /** The task outgrew these rows (a steer, a cancel): an old announcement must not be spoken. */
  invalidate(taskId: string, belowRevision: number): Promise<void>;
  /** A live row whose deadline has passed is not worth saying any more. */
  expireDue(at: number): Promise<void>;
  /** Quiet hours are over: the queue becomes pending, and r-b speaks the rows it gets back. */
  releaseQuiet(at: number): Promise<StoredNotification[]>;
  /**
   * The row went to Telegram: it is `escalated` (unless the owner acknowledged it meanwhile) and the
   * moment is kept, so neither a second call nor a restart sends it again. Only a row the contact
   * gave up on goes this far (r-c).
   */
  markEscalated(id: string, at: number): Promise<void>;
  /**
   * The row went to Telegram but is still worth speaking — an approval that was sent at once, or a
   * row the voice cap sent as text. Only the moment is kept; the status stays as it was (r-c).
   */
  markTextSent(id: string, at: number): Promise<void>;
  /**
   * The row of the question that was answered: the owner answered it on the phone, so nothing is
   * left to say about it (s-ask-3). The row is found by the request id its payload carries.
   */
  acknowledgeQuestion(requestId: string): Promise<void>;
};

/**
 * The routine occurrence a stored payload carries (evo-c1), read at the boundary: only the fields
 * with their real types survive, so a payload written by anything else tells delivery nothing.
 */
const routineMetaOf = (value: unknown): RoutineNotificationMeta | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  const meta = value as Record<string, unknown>;
  if (typeof meta.id !== "string" || typeof meta.scheduledAt !== "number" || typeof meta.revision !== "number") {
    return undefined;
  }
  return {
    id: meta.id,
    scheduledAt: meta.scheduledAt,
    revision: meta.revision,
    ...(typeof meta.sourceConv === "string" ? { sourceConv: meta.sourceConv } : {}),
    ...(typeof meta.sourceSeq === "number" ? { sourceSeq: meta.sourceSeq } : {}),
  };
};

const notificationOf = (row: Row): StoredNotification => {
  const payload = JSON.parse(row.payload) as Notification;
  const routine = routineMetaOf(payload.routine);
  const { routine: _dropped, ...base } = payload;
  return {
    ...base,
    ...(routine === undefined ? {} : { routine }),
    priority: row.priority,
    status: row.status as NotificationStatus,
    ...(row.merged_into === null ? {} : { mergedInto: row.merged_into }),
    attemptCount: row.attempt_count,
    ...(row.next_retry_at === null ? {} : { nextRetryAt: row.next_retry_at }),
    ...(row.expires_at === null ? {} : { expiresAt: row.expires_at }),
    ...(row.initiator === null ? {} : { initiator: row.initiator as Initiator }),
    createdAt: row.created_at,
    ...(row.telegram_sent_at === null ? {} : { telegramSentAt: row.telegram_sent_at }),
    saidMissed: row.said_missed === 1,
    // A boundary: the column holds only a `Conv` the enqueue or `toPhone` wrote.
    ...(row.conv === null ? {} : { conv: row.conv as Conv }),
    // The chain's count (k-hop-1): the column's default filled every older row with 0.
    hop: row.hop,
  };
};

/** `IN (?, ?, ?)` for the ids a batch call names; an empty batch changes nothing. */
const idList = (ids: string[]): string => ids.map(() => "?").join(", ");

/** A row is live while it is still waiting for the owner: what a newer enqueue may merge into. */
const LIVE = "status IN ('pending', 'queued_quiet')";

/**
 * An approval and the task's other results are two things to say; each merges only with its own.
 * A finding (k-finding-1) and a think row (k-mind-1) merge with no row and no row merges into them: each is told once.
 */
const sameKind = (row: Row, kind: Notification["kind"]): boolean =>
  row.kind !== FINDING && kind !== FINDING && row.kind !== THINK && kind !== THINK &&
  (row.kind === APPROVAL) === (kind === APPROVAL) &&
  (row.kind === QUESTION) === (kind === QUESTION) &&
  (row.kind === REMINDER) === (kind === REMINDER);

export function createNotifier(options: NotifierOptions): Notifier {
  const { database, quiet } = options;

  const setStatus = (ids: string[], status: NotificationStatus, extra = ""): Promise<void> =>
    ids.length === 0
      ? Promise.resolve()
      : database.run(
          `UPDATE ha_notifications SET status = ?${extra} WHERE id IN (${idList(ids)})`,
          status,
          ...ids,
        );

  return {
    async enqueue(n, executor) {
      const at = options.now();
      const insert = async (transaction: SqliteExecutor) => {
        const live = await transaction.all<Row>(
          `SELECT * FROM ha_notifications WHERE task = ? AND ${LIVE} ORDER BY created_at, rowid`,
          n.taskId,
        );
        const merged = live.filter((row) => sameKind(row, n.kind));
        // The row keeps the higher priority of the payloads it replaced, and the newest payload.
        const priority = Math.max(n.priority, ...merged.map((row) => row.priority));
        // The newer row keeps the larger chain count of the two (k-hop-1), so a timer row at 0 that
        // merges into a runaway chain never resets it.
        const hop = Math.max(n.hop ?? 0, ...merged.map((row) => row.hop));
        const notification: Notification = {
          id: n.id,
          taskId: n.taskId,
          revision: n.revision,
          kind: n.kind,
          ...(n.requestId === undefined ? {} : { requestId: n.requestId }),
          ...(n.via === undefined ? {} : { via: n.via }),
          ...(n.tone === undefined ? {} : { tone: n.tone }),
          ...(n.routine === undefined ? {} : { routine: n.routine }),
          text: n.text,
        };
        // At night everything waits for 8:00 except an approval, which r-c sends to Telegram at
        // once, and a question, whose card went at once as well (s-ask-3).
        const status: NotificationStatus =
          isQuiet(at, quiet) && n.kind !== APPROVAL && n.kind !== QUESTION ? "queued_quiet" : "pending";
        const expiresAt = n.kind === APPROVAL && n.expiresAt !== undefined ? n.expiresAt : at + TTL_MS;
        await transaction.run(
          `INSERT INTO ha_notifications
            (id, task, revision, kind, priority, payload, status, expires_at, created_at, conv, hop)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          notification.id,
          n.taskId,
          n.revision,
          n.kind,
          priority,
          JSON.stringify(notification),
          status,
          expiresAt,
          at,
          n.conv ?? null,
          hop,
        );
        for (const row of merged) {
          await transaction.run(
            "UPDATE ha_notifications SET status = 'merged', merged_into = ? WHERE id = ?",
            notification.id,
            row.id,
          );
        }
        return notification;
      };
      return executor === undefined ? database.transaction(insert) : insert(executor);
    },

    async get(id) {
      const row = await database.get<Row>("SELECT * FROM ha_notifications WHERE id = ?", id);
      return row === undefined ? undefined : notificationOf(row);
    },

    async list(status) {
      const rows =
        status === undefined
          ? await database.all<Row>("SELECT * FROM ha_notifications ORDER BY created_at, rowid")
          : await database.all<Row>(
              "SELECT * FROM ha_notifications WHERE status = ? ORDER BY created_at, rowid",
              status,
            );
      return rows.map(notificationOf);
    },

    markSpeaking: (ids) => setStatus(ids, "speaking"),
    markWaitingAck: (ids) => setStatus(ids, "waiting_ack"),

    async scheduleRetry(id, at, initiator) {
      await database.run(
        "UPDATE ha_notifications SET next_retry_at = ?, initiator = ? WHERE id = ?",
        at,
        initiator,
        id,
      );
    },

    acknowledge: (id) => setStatus([id], "acknowledged"),

    returnPending: (ids) => setStatus(ids, "pending", ", attempt_count = attempt_count + 1"),

    async invalidate(taskId, belowRevision) {
      await database.run(
        `UPDATE ha_notifications SET status = 'expired'
          WHERE task = ? AND revision < ? AND ${LIVE}`,
        taskId,
        belowRevision,
      );
    },

    async expireDue(at) {
      await database.run(
        `UPDATE ha_notifications SET status = 'expired'
          WHERE status IN ('pending', 'queued_quiet', 'speaking', 'waiting_ack')
            AND expires_at IS NOT NULL AND expires_at <= ?`,
        at,
      );
    },

    async markEscalated(id, at) {
      await database.run(
        `UPDATE ha_notifications SET status = 'escalated', telegram_sent_at = ?
          WHERE id = ? AND status != 'acknowledged'`,
        at,
        id,
      );
    },

    async markTextSent(id, at) {
      await database.run(
        `UPDATE ha_notifications SET telegram_sent_at = ?
          WHERE id = ? AND status != 'acknowledged'`,
        at,
        id,
      );
    },

    async acknowledgeQuestion(requestId) {
      const rows = await database.all<{ id: string }>(
        "SELECT id FROM ha_notifications WHERE kind = 'question' AND json_extract(payload, '$.requestId') = ?",
        requestId,
      );
      await setStatus(
        rows.map((row) => row.id),
        "acknowledged",
      );
    },

    async releaseQuiet(at) {
      if (isQuiet(at, quiet)) return [];
      return database.transaction(async (transaction) => {
        const rows = await transaction.all<Row>(
          "SELECT * FROM ha_notifications WHERE status = 'queued_quiet' ORDER BY created_at, rowid",
        );
        if (rows.length === 0) return [];
        await transaction.run("UPDATE ha_notifications SET status = 'pending' WHERE status = 'queued_quiet'");
        return rows.map((row) => ({ ...notificationOf(row), status: "pending" as const }));
      });
    },
  };
}
