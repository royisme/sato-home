// The agent's threads (k-thread-1, section 2a "Threads"): the name rule, the table `ha_threads` and
// the conversation id of every conversation. A thread (a space, `docs/arch/spaces.md`) has an id and a
// name (k-spaceid-1): its conversation, the key every store names it by, is `thread:id:<n>` from its
// row id, and its name is what the owner and the agent call it. The agent addresses it as
// `thread:<name>`: the index turns that name into the key where words come in (`convNamed` and `open`,
// `existing`) and the key into `thread:<name>` where words go out (`label`). No name equals a key,
// because a name holds no `:`; so a key that reached a text is refused by the name rule, never read
// as a name. The agent opens a thread with its first `post_note` to a new name. The host checks the
// name and keeps the address: it never decides that a thread is needed or what goes into one. The
// table holds no column of any channel, so a view reads a thread with `list()` and `journal.lines`.
//
// The fixed conversations keep the ids -1 to -5; a thread's id is `-(1000 + ha_threads.id)`.
// The index is in memory: `load` fills it once at start, and an `open` or a `rename` changes it only
// after the caller's transaction committed, so a rolled-back write leaves the index as it was.
//
// Callers: `wiring/tasks.ts` builds it once and passes it on; `run.ts` calls `load`. The tools of a
// turn read `conversationId` and `convOf`, and every text the agent reads names a conversation with
// `label`; `channels/telegram/telegram-channel.ts` gives the one listener of `openedThrough`
// (k-tgopen-1) and of `renamedThrough` (k-spaceid-1); `channels/page/page-spaces.ts` renames. A test
// passes an in-memory database with the migrations.

import type { ConversationId } from "@earendil-works/pi-durable";
import type { SqliteDatabase, SqliteExecutor } from "@earendil-works/pi-durable/storage/sqlite";
import { isThread, type Conv, type OwnConv, type ThreadConv } from "./journal";

/** The longest thread name, in characters. */
export const THREAD_NAME_CHARS = 40;

const THREAD_PREFIX = "thread:";

/**
 * A character no thread name holds: a path separator, the colon of the conversation name, a line
 * break (U+2028 and U+2029 too) or a control character. It must not match a letter or digit of
 * any script, a space or a hyphen: `法语` and `job interview-2` are names.
 */
const FORBIDDEN = /[/\\:\p{Cc}\u2028\u2029]/u;

/** The name rule as the agent reads it in a refusal. */
export const THREAD_NAME_RULE =
  `a thread name is 1 to ${THREAD_NAME_CHARS} characters, with no /, \\, :, line break or control character, and does not start with a dot`;

/** The name of a thread, trimmed, or the rule it breaks. The name becomes a file name (`threads/<name>.md`), so no name leaves its directory. */
export function threadName(text: string): { name: string } | { refused: string } {
  const name = text.trim();
  const chars = [...name].length;
  if (chars < 1 || chars > THREAD_NAME_CHARS || FORBIDDEN.test(name) || name.startsWith(".")) return { refused: THREAD_NAME_RULE };
  return { name };
}

/**
 * The ids of the fixed conversations. pi-durable's `ConversationId` is a number it allocates from 1
 * up, so a negative number never names a durable conversation.
 */
const OWN_IDS: Record<OwnConv, number> = { page: -1, device: -2, telegram: -3, self: -4, chat: -5 };

// A boundary: the keys of the record above are the names in OwnConv.
const OWN_CONVS = Object.keys(OWN_IDS) as OwnConv[];

/** A thread's id is `-(THREAD_ID_BASE + ha_threads.id)`, below every fixed one. */
const THREAD_ID_BASE = 1000;

/**
 * What a tool's conversation argument names: a fixed conversation, or `thread:<name>` with a valid name,
 * whether or not that thread exists yet; the index turns the name into its key. Anything else is a
 * refusal with its reason, a key (`thread:id:<n>`) too, because its `:` breaks the name rule.
 */
export function convNamed(text: string): { conv: OwnConv } | { name: string } | { refused: string } {
  const own = OWN_CONVS.find((conv) => conv === text);
  if (own !== undefined) return { conv: own };
  if (!text.startsWith(THREAD_PREFIX)) return { refused: `a conversation is ${OWN_CONVS.join(", ")} or thread:<name>` };
  return threadName(text.slice(THREAD_PREFIX.length));
}

/** A thread's key (k-spaceid-1): `thread:id:<n>`, from its `ha_threads` row id. It starts with `thread:`, so `isThread` holds. */
export const threadKey = (id: number): ThreadConv => `${THREAD_PREFIX}id:${id}`;

/** The text the agent reads for a conversation, as stored or as a `Conv`: `thread:<name>` for a thread's key, the text itself otherwise. */
export type Label = (conv: string) => string;

export type Thread = { conv: ThreadConv; name: string; createdAt: number };

type ThreadRow = { id: number; name: string; created_at: number };

export type Threads = ReturnType<typeof createThreads>;

export function createThreads(database: SqliteDatabase, now: () => number = () => Date.now()) {
  /** The committed rows of `ha_threads`, by row id; the key of each to its id, and each name to its key. */
  const byId = new Map<number, Thread>();
  const idOf = new Map<string, number>();
  const byName = new Map<string, ThreadConv>();
  /** The one listener told a thread opened (k-tgopen-1), given once by `openedThrough`; before it, an open tells nobody. */
  let opened: ((conv: ThreadConv) => void) | undefined;
  /** The one listener told a thread was renamed (k-spaceid-1), given once by `renamedThrough`. */
  let renamed: ((conv: ThreadConv) => void) | undefined;
  const keep = (row: ThreadRow): void => {
    const conv = threadKey(row.id);
    const old = byId.get(row.id);
    if (old !== undefined) byName.delete(old.name);
    byId.set(row.id, { conv, name: row.name, createdAt: row.created_at });
    idOf.set(conv, row.id);
    byName.set(row.name, conv);
  };
  const list = (): Thread[] => [...byId].sort(([a], [b]) => a - b).map(([, thread]) => ({ ...thread }));
  /** A thread's name, or undefined for a fixed conversation or a key not in the index. */
  const nameOf = (conv: string): string | undefined => {
    const id = idOf.get(conv);
    return id === undefined ? undefined : byId.get(id)?.name;
  };
  const label: Label = (conv) => {
    const name = nameOf(conv);
    return name === undefined ? conv : `${THREAD_PREFIX}${name}`;
  };

  return {
    /** Reads the table once, at the store stage of `run.ts`, before any turn or tool can run. */
    async load(): Promise<void> {
      for (const row of await database.all<ThreadRow>("SELECT id, name, created_at FROM ha_threads ORDER BY id")) keep(row);
    },

    /**
     * The thread of a name, found by its name, or its row inserted in the caller's transaction if the
     * name is new. `name` is one that passed `threadName`. The index learns the row only from `apply`,
     * which the caller calls after its transaction resolved: the adapter has no commit hook, and a
     * rolled-back row is no thread. `apply` of a thread already indexed does nothing. On the new-row
     * branch alone, `apply` also tells the listener of `openedThrough` that the thread opened.
     */
    async open(name: string, tx: SqliteExecutor): Promise<{ conv: ThreadConv; apply(): void }> {
      const known = byName.get(name);
      if (known !== undefined) return { conv: known, apply: () => {} };
      await tx.run("INSERT INTO ha_threads (name, created_at) VALUES (?, ?) ON CONFLICT(name) DO NOTHING", name, now());
      const row = await tx.get<ThreadRow>("SELECT id, name, created_at FROM ha_threads WHERE name = ?", name);
      if (row === undefined) throw new Error(`ha_threads has no row for ${name}`);
      const conv = threadKey(row.id);
      return { conv, apply: () => { if (idOf.has(conv)) return; keep(row); opened?.(conv); } };
    },

    /**
     * Renames a thread in the caller's transaction (k-spaceid-1). `name` passed `threadName` and no other
     * thread has it; the key, and so every row that names the thread, stays. `apply`, called after the
     * transaction resolved, moves the name in the index and tells the listener of `renamedThrough`.
     */
    async rename(conv: ThreadConv, name: string, tx: SqliteExecutor): Promise<{ apply(): void }> {
      const id = idOf.get(conv);
      const old = id === undefined ? undefined : byId.get(id);
      if (id === undefined || old === undefined) throw new Error(`no thread ${conv}`);
      await tx.run("UPDATE ha_threads SET name = ? WHERE id = ?", name, id);
      return { apply: () => { keep({ id, name, created_at: old.createdAt }); renamed?.(conv); } };
    },

    /** The one listener told a thread opened (k-tgopen-1), given once by the Telegram channel as
     * `wiring/delivery.ts` gives `wakeThrough`, so a thread gets its address without waiting on a turn. */
    openedThrough(onOpened: (conv: ThreadConv) => void): void {
      opened = onOpened;
    },

    /** The one listener told a thread was renamed (k-spaceid-1), given once by the Telegram channel, so its topic takes the new name. */
    renamedThrough(onRenamed: (conv: ThreadConv) => void): void {
      renamed = onRenamed;
    },

    /** Every thread, oldest first. */
    list,

    /** Whether a text is the key of a thread in the index: the page addresses a space by the key its list gave. */
    has: (conv: string): conv is ThreadConv => idOf.has(conv),

    /** The key of the thread that has this name now, or undefined. */
    keyOf: (name: string): ThreadConv | undefined => byName.get(name),

    nameOf,

    label,

    /** The conversation id a turn's tool calls carry. A thread that is not in the table has none. */
    conversationId(conv: Conv): ConversationId {
      const id = isThread(conv) ? idOf.get(conv) : undefined;
      if (isThread(conv) && id === undefined) throw new Error(`no thread ${conv}`);
      // A boundary: the brand pi-durable puts on its own ids, applied to a number it never allocates.
      return (isThread(conv) ? -(THREAD_ID_BASE + (id ?? 0)) : OWN_IDS[conv]) as ConversationId;
    },

    /** The coordinator conversation a call runs in, or undefined for the old durable conversation. */
    convOf(conversationId: ConversationId): Conv | undefined {
      return OWN_CONVS.find((conv) => OWN_IDS[conv] === conversationId) ?? byId.get(-conversationId - THREAD_ID_BASE)?.conv;
    },

    /** A conversation a tool reads or summarises: a fixed conversation or a thread that exists, named `thread:<name>`. */
    existing(text: string): { conv: Conv } | { refused: string } {
      const named = convNamed(text);
      if ("refused" in named) return named;
      if ("conv" in named) return { conv: named.conv };
      const conv = byName.get(named.name);
      if (conv !== undefined) return { conv };
      const mine = list().map((thread) => label(thread.conv));
      return { refused: `no thread ${named.name}; your threads: ${mine.length === 0 ? "none" : mine.join(", ")}` };
    },
  };
}
