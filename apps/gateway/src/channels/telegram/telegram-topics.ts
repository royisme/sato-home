// Telegram's address of a thread (k-tgtopic-1, section 2a "Threads", Switch): a private-chat topic
// (`message_thread_id`, Bot API 9.3). The thread itself stays channel-neutral (`ha_threads`,
// `coordinator/threads.ts`); this module keeps the topic id of each thread in `ha_thread_topics`,
// routes an owner message by the topic id on it alone (never by its words, rule 5), and builds the
// delivery port that sends a thread's wake turns into its topic, making the topic when the thread
// opens and again on a send that finds none (k-tgopen-1). The routing is the chat's (`telegram-chat.ts`),
// which calls `route` for every message, tap and recovered message that carries a topic. A thread is
// kept by its key (k-spaceid-1), so a rename keeps its topic; the topic takes the thread's new name
// through `rename` (`editForumTopic`), given to the thread index through `renamedThrough`.
//
// The index is in memory: `load` fills it once at start, and every write updates it after the row
// is written, so the delivery port can decide synchronously whether a thread has an address.
//
// Callers: `telegram-channel.ts` builds it and wires `route`, the port and the task lookup, and
// gives the thread index the ports' `open` (`openedThrough`, k-tgopen-1); the tests pass an
// in-memory database with the real migrations and a fake Bot API.

import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import type { DeliveryPort } from "../../coordinator/delivery";
import type { Conv, ThreadConv } from "../../coordinator/journal";
import { threadKey, threadName, type Threads } from "../../coordinator/threads";
import type { SendTopic, Telegram } from "./telegram";
import type { ApiResult } from "./telegram-api";
import type { SentLog } from "./telegram-sent";

/** A thread's topic: its id, and when a send found it deleted (absent while it lives). */
export type ThreadTopic = { topic: number; goneAt?: number };

/** The topic an owner message carries: its id, its name when Telegram sent one, and whether the message is the topic's creation. */
export type TgTopic = { id: number; name?: string; created?: boolean };

/**
 * The Bot API's words for a send into a topic the owner deleted. They must not match the other 400s
 * a send meets, such as "message to edit not found" or "chat not found".
 */
const TOPIC_GONE_WORDS = ["message thread not found", "TOPIC_DELETED"];

/**
 * One row binds a thread to a topic, or moves it to a new topic and clears a `gone_at` (the thread id is the key).
 * The thread is found by its name now: the name the index gives, or the one just opened in the same transaction.
 */
const BIND = `INSERT INTO ha_thread_topics (thread_id, topic, gone_at)
  SELECT id, ?, NULL FROM ha_threads WHERE name = ?
  ON CONFLICT(thread_id) DO UPDATE SET topic = excluded.topic, gone_at = NULL`;

export type Topics = ReturnType<typeof createTopics>;

export function createTopics(deps: { database: SqliteDatabase; threads: Pick<Threads, "open" | "keyOf" | "nameOf"> }) {
  const { database } = deps;
  const byConv = new Map<string, ThreadTopic>();
  const byTopic = new Map<number, ThreadConv>();
  const keep = (conv: ThreadConv, topic: number, goneAt?: number): void => {
    const old = byConv.get(conv);
    if (old !== undefined && old.topic !== topic) byTopic.delete(old.topic);
    byConv.set(conv, goneAt === undefined ? { topic } : { topic, goneAt });
    byTopic.set(topic, conv);
  };
  /** The thread's topic while it lives; undefined with no topic or a deleted one. */
  const live = (conv: string): number | undefined => {
    const found = byConv.get(conv);
    return found === undefined || found.goneAt !== undefined ? undefined : found.topic;
  };
  const bind = async (conv: ThreadConv, topic: number): Promise<void> => {
    await database.run(BIND, topic, deps.threads.nameOf(conv) ?? null);
    keep(conv, topic);
  };

  return {
    /** Reads the table once at start, after the threads are loaded and before the poll starts. */
    async load(): Promise<void> {
      const rows = await database.all<{ thread_id: number; topic: number; gone_at: number | null }>(
        "SELECT thread_id, topic, gone_at FROM ha_thread_topics",
      );
      for (const row of rows) keep(threadKey(row.thread_id), row.topic, row.gone_at ?? undefined);
    },

    /** The thread a topic is the address of. */
    threadOf: (topic: number): ThreadConv | undefined => byTopic.get(topic),

    /** The thread's topic, deleted or not. */
    topicOf: (conv: Conv): ThreadTopic | undefined => byConv.get(conv),

    live,

    /** Every thread with a live topic, for the recovery at start (k-tgtopic-1, acceptance 10). */
    lives: (): { conv: ThreadConv; topic: number }[] =>
      [...byTopic].flatMap(([topic, conv]) => (live(conv) === topic ? [{ conv, topic }] : [])),

    bind,

    /** A send found the topic deleted: `gone_at` is set and the id stays, so the owner's next message there clears it. */
    async gone(conv: ThreadConv, at: number): Promise<void> {
      const found = byConv.get(conv);
      if (found === undefined) return;
      await database.run("UPDATE ha_thread_topics SET gone_at = ? WHERE topic = ?", at, found.topic);
      keep(conv, found.topic, at);
    },

    /**
     * The conversation of an owner message in a topic, read from the topic id only. A known topic is
     * its thread (a `gone_at` on it is cleared). An unknown one binds the thread of its name when
     * that thread has no live topic, or opens it; a name that is absent, taken by a thread with a
     * live topic, or refused by the name rule gives the name `topic-<id>`.
     */
    async route(topic: TgTopic): Promise<ThreadConv> {
      const known = byTopic.get(topic.id);
      if (known !== undefined) {
        if (byConv.get(known)?.goneAt !== undefined) await bind(known, topic.id);
        return known;
      }
      const checked = topic.name === undefined ? undefined : threadName(topic.name);
      const named = checked !== undefined && "name" in checked ? deps.threads.keyOf(checked.name) : undefined;
      const name = checked !== undefined && "name" in checked && (named === undefined || live(named) === undefined) ? checked.name : `topic-${topic.id}`;
      const opening = await database.transaction(async (tx) => {
        const opened = await deps.threads.open(name, tx);
        await tx.run(BIND, topic.id, name);
        return opened;
      });
      // The rows are committed: this index learns the topic first, so the opened listener of the
      // thread index (k-tgopen-1) finds it bound and makes no second topic for the owner's own.
      keep(opening.conv, topic.id);
      opening.apply();
      return opening.conv;
    },

    /** The live topic of the thread a task was started in (`ha_tasks.conv`); undefined for main, `self` or a thread with no live topic. */
    async ofTask(taskId: string): Promise<SendTopic | undefined> {
      const row = await database.get<{ conv: string | null }>("SELECT conv FROM ha_tasks WHERE id = ?", taskId);
      const id = row?.conv === null || row?.conv === undefined ? undefined : live(row.conv);
      const conv = id === undefined ? undefined : byTopic.get(id);
      return id === undefined || conv === undefined ? undefined : { conv, id };
    },
  };
}

/** What `getMe` says of topic mode; only `getMe` returns the second field. */
type TopicMode = { has_topics_enabled?: boolean; allows_users_to_create_topics?: boolean };

/** Reads topic mode once at start through the raw call; an absent field reads false, and a failed call is topics off. */
export async function readTopicMode(
  api: { call<T>(method: string, params: object): Promise<ApiResult<T>> },
  onStage: (stage: string, fields?: Record<string, unknown>) => void,
): Promise<boolean> {
  const me = await api.call<TopicMode>("getMe", {});
  if (!me.ok) {
    onStage("telegram_topics_failed", { reason: me.reason });
    return false;
  }
  const enabled = me.result.has_topics_enabled === true;
  onStage("telegram_topics", { enabled, users_create: me.result.allows_users_to_create_topics === true });
  return enabled;
}

export type TopicPortsDeps = {
  topics: Pick<Topics, "topicOf" | "bind" | "gone" | "live">;
  /** A thread's name now (`threads.nameOf`, k-spaceid-1): a topic is made and renamed with it. */
  nameOf(conv: ThreadConv): string | undefined;
  /** Topic mode as `getMe` said at start. */
  on(): boolean;
  api: { call<T>(method: string, params: object): Promise<ApiResult<T>> };
  telegram: Pick<Telegram, "send">;
  chatId: number;
  sent: Pick<SentLog, "record">;
  now(): number;
  onStage(stage: string, fields?: Record<string, unknown>): void;
  onRecordFailed?(error: unknown): void;
};

/**
 * `ports.thread` of the delivery (k-thread-1): a port for a thread while topics are on and the
 * thread has no topic or a live one; none when topics are off or the topic is deleted, so nobody
 * reads the turn. A thread's topic is made when the thread opens (`open`, given to the thread
 * index through `openedThrough`, k-tgopen-1), and a send that finds none makes it first
 * (`createForumTopic`), bound before the send; at most one create runs per thread at a time,
 * shared between an open and a send in flight. A send that finds the topic deleted marks it gone
 * and fails, as any failed send does; nothing is sent to main instead.
 */
export function createTopicPorts(deps: TopicPortsDeps) {
  const creating = new Map<ThreadConv, Promise<{ topic: number } | { reason: string }>>();
  const create = (conv: ThreadConv): Promise<{ topic: number } | { reason: string }> => {
    const running = creating.get(conv);
    if (running !== undefined) return running;
    const made = (async () => {
      const name = deps.nameOf(conv);
      if (name === undefined) return { reason: `no thread ${conv}` };
      const result = await deps.api.call<{ message_thread_id: number }>("createForumTopic", { chat_id: deps.chatId, name });
      if (!result.ok) return { reason: result.reason };
      await deps.topics.bind(conv, result.result.message_thread_id);
      deps.onStage("telegram_topic_created", { topic: result.result.message_thread_id });
      return { topic: result.result.message_thread_id };
    })().finally(() => creating.delete(conv));
    creating.set(conv, made);
    return made;
  };
  const port = (conv: ThreadConv): DeliveryPort | undefined => {
    if (!deps.on() || deps.topics.topicOf(conv)?.goneAt !== undefined) return undefined;
    return {
      async send(text, meta) {
        const known = deps.topics.topicOf(conv);
        if (known?.goneAt !== undefined) return { ok: false, reason: "the thread's topic was deleted" };
        const made = known === undefined ? await create(conv) : { topic: known.topic };
        if ("reason" in made) return { ok: false, reason: made.reason };
        const result = await deps.telegram.send(text, { markdown: true, topic: { conv, id: made.topic } });
        if (!result.ok) {
          if (TOPIC_GONE_WORDS.some((words) => result.reason.includes(words))) {
            await deps.topics.gone(conv, deps.now());
            deps.onStage("telegram_topic_gone", { topic: made.topic });
          }
          return result;
        }
        if (meta !== undefined) {
          try {
            await deps.sent.record(result.messageIds, meta.seq);
          } catch (error) {
            deps.onRecordFailed?.(error);
          }
        }
        return result;
      },
    };
  };
  /**
   * A thread opened (k-tgopen-1): the topic is made now, through the same `create` a send shares,
   * and nothing waits for it. Topics off, or a thread that already has a topic (live or gone),
   * makes nothing; a create that answers a reason or throws is one `telegram_topic_failed` line,
   * and the thread's first send still tries again.
   */
  const open = (conv: ThreadConv): void => {
    if (!deps.on() || deps.topics.topicOf(conv) !== undefined) return;
    void create(conv).then(
      (made) => {
        if ("reason" in made) deps.onStage("telegram_topic_failed", { reason: made.reason });
      },
      (error: unknown) => {
        deps.onStage("telegram_topic_failed", { message: error instanceof Error ? error.message : String(error) });
      },
    );
  };
  /**
   * A thread was renamed (k-spaceid-1): its live topic takes the new name with `editForumTopic`, which works in a
   * private chat with a user (Bot API). Topics off, or no live topic, does nothing; a call that answers a reason or
   * throws is one `telegram_topic_rename` line and changes nothing else: the rename stands.
   */
  const rename = (conv: ThreadConv): void => {
    const topic = deps.topics.live(conv);
    const name = deps.nameOf(conv);
    if (!deps.on() || topic === undefined || name === undefined) return;
    void deps.api.call<boolean>("editForumTopic", { chat_id: deps.chatId, message_thread_id: topic, name }).then(
      (result) => {
        if (!result.ok) deps.onStage("telegram_topic_rename", { topic, reason: result.reason });
      },
      (error: unknown) => {
        deps.onStage("telegram_topic_rename", { topic, message: error instanceof Error ? error.message : String(error) });
      },
    );
  };
  return { port, open, rename };
}
