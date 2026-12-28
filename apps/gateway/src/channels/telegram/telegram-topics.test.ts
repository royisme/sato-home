// Purpose: a private-chat topic is the address of a thread (k-tgtopic-1): routing by the topic id alone, the bind upsert, the
// delivery port's one create and its "topic gone" mark, a task's topic, and the `getMe` line. In-memory database with
// the real migrations; the Bot API and the send client are fakes in the reference shapes of 2026-11-16. No model, no network.
// A thread's key is `thread:id:<n>` and the topic follows a rename by `editForumTopic` (k-spaceid-1).
import { afterEach, expect, test } from "bun:test";
import { openDb, type OpenedDb } from "../../db/open";
import { createThreads } from "../../coordinator/threads";
import type { ThreadConv } from "../../coordinator/journal";
import type { SendSource, Telegram } from "./telegram";
import type { ApiResult } from "./telegram-api";
import { createTopicPorts, createTopics, readTopicMode } from "./telegram-topics";

const markdown = { markdown: true } as const;
const AT = Date.parse("2026-11-16T09:00:00Z");
const opened: OpenedDb[] = [];
afterEach(async () => { for (const db of opened.splice(0)) await db.close(); });

async function setup() {
  const db = await openDb(":memory:");
  opened.push(db);
  const threads = createThreads(db.database, () => AT);
  await threads.load();
  const topics = createTopics({ database: db.database, threads });
  await topics.load();
  const open = async (name: string): Promise<ThreadConv> => {
    const result = await db.database.transaction((tx) => threads.open(name, tx));
    result.apply();
    return result.conv;
  };
  const rows = () => db.database.all("SELECT t.name, tt.topic, tt.gone_at FROM ha_thread_topics tt JOIN ha_threads t ON t.id = tt.thread_id ORDER BY t.id");
  return { db, threads, topics, open, rows };
}

/** The Bot API as the port and `readTopicMode` call it: every call recorded, `createForumTopic` answers topic 500, 501, ..., failing the first `failCreate` calls. */
const fakeApi = (
  me: object = { id: 1, is_bot: true, first_name: "jarvis", has_topics_enabled: true, allows_users_to_create_topics: true },
  failCreate = 0,
  failEdit?: string,
) => {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  let next = 500;
  return {
    calls,
    async call<T>(method: string, params: object): Promise<ApiResult<T>> {
      calls.push({ method, params: params as Record<string, unknown> });
      // Let a second send start while the first create is still out.
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (method === "createForumTopic") {
        if (failCreate-- > 0) return { ok: false, status: 400, reason: "Bad Request: TOPIC_CLOSED" };
        return { ok: true, result: { message_thread_id: next++, name: (params as { name: string }).name, icon_color: 7322096 } as T };
      }
      if (method === "getMe") return { ok: true, result: me as T };
      if (method === "editForumTopic" && failEdit !== undefined) return { ok: false, status: 400, reason: failEdit };
      return { ok: true, result: {} as T };
    },
  };
};

/** The send client: every send recorded; `failWith` answers the next sends with that reason. */
const fakeTelegram = () => {
  const sends: { text: string; options?: SendSource }[] = [];
  let failWith: string | undefined;
  const telegram: Pick<Telegram, "send"> = {
    send: async (text, options) => {
      sends.push(options === undefined ? { text } : { text, options });
      return failWith === undefined ? { ok: true, messageIds: [900 + sends.length] } : { ok: false, reason: failWith };
    },
  };
  return { sends, telegram, fail: (reason: string) => { failWith = reason; } };
};

const portsOver = (s: Awaited<ReturnType<typeof setup>>, on = true, api = fakeApi()) => {
  const telegram = fakeTelegram();
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  const recorded: { ids: number[]; seq: number }[] = [];
  const ports = createTopicPorts({ nameOf: s.threads.nameOf,
    topics: s.topics,
    on: () => on,
    api,
    telegram: telegram.telegram,
    chatId: 42,
    sent: { record: async (ids, seq) => void recorded.push({ ids, seq }) },
    now: () => AT,
    onStage: (stage, fields) => void stages.push(fields === undefined ? { stage } : { stage, fields }),
  });
  return { api, telegram, stages, recorded, port: ports.port, open: ports.open, rename: ports.rename };
};

test("routing reads the topic id only: known, unknown with a name, no name, a name taken by a live topic, and a refused name", async () => {
  // Purpose: prove `route` gives a known topic its thread, binds or opens the thread of the topic's name, and falls back to `topic-<id>` when the name is absent, taken by a live topic or refused.
  const s = await setup();
  const french = await s.topics.route({ id: 10, name: "法语", created: true });
  expect(french).toBe("thread:id:1");
  expect(s.threads.nameOf(french)).toBe("法语");
  expect(await s.topics.route({ id: 10 })).toBe(french);
  expect(await s.topics.route({ id: 11 })).toBe(s.threads.keyOf("topic-11")!);
  expect(await s.topics.route({ id: 12, name: "法语" })).toBe(s.threads.keyOf("topic-12")!);
  expect(await s.topics.route({ id: 13, name: "a/b" })).toBe(s.threads.keyOf("topic-13")!);
  // A thread the agent opened, with no topic yet, is bound by its name.
  const interview = await s.open("面试");
  expect(await s.topics.route({ id: 14, name: "面试" })).toBe(interview);
  expect(await s.rows()).toEqual([
    { name: "法语", topic: 10, gone_at: null },
    { name: "topic-11", topic: 11, gone_at: null },
    { name: "topic-12", topic: 12, gone_at: null },
    { name: "topic-13", topic: 13, gone_at: null },
    { name: "面试", topic: 14, gone_at: null },
  ]);
  expect(s.threads.keyOf("topic-11")).toBe("thread:id:2");
  expect(s.topics.lives()).toContainEqual({ conv: french, topic: 10 });
});

test("bind of a thread whose topic is gone to a new topic leaves one row with the new id and no gone_at", async () => {
  // Purpose: prove `bind` is an upsert on thread_id that moves the thread to the new topic and clears `gone_at`, in the table and in the index.
  const s = await setup();
  const conv = await s.open("法语");
  await s.topics.bind(conv, 10);
  await s.topics.gone(conv, AT);
  expect(await s.rows()).toEqual([{ name: "法语", topic: 10, gone_at: AT }]);
  expect(s.topics.live(conv)).toBeUndefined();
  expect(s.topics.lives()).toEqual([]);
  await s.topics.bind(conv, 20);
  expect(await s.rows()).toEqual([{ name: "法语", topic: 20, gone_at: null }]);
  expect(s.topics.live(conv)).toBe(20);
  expect(s.topics.threadOf(10)).toBeUndefined();
  expect(s.topics.lives()).toEqual([{ conv, topic: 20 }]);
  // A restart reads the same.
  const again = createTopics({ database: s.db.database, threads: s.threads });
  await again.load();
  expect(again.lives()).toEqual([{ conv, topic: 20 }]);
});

test("the port creates exactly one topic for two sends in a row of a thread with no topic, and both go into it", async () => {
  // Purpose: prove `ports.thread` creates the topic once (named after the thread), binds it before the send, and sends each segment with that topic.
  const s = await setup();
  const conv = await s.open("法语");
  const p = portsOver(s);
  const port = p.port(conv)!;
  const [first, second] = await Promise.all([port.send("Bonjour", { seq: 3 }), port.send("Ça va ?")]);
  expect(first.ok && second.ok).toBe(true);
  expect(p.api.calls).toEqual([{ method: "createForumTopic", params: { chat_id: 42, name: "法语" } }]);
  expect(p.telegram.sends).toEqual([
    { text: "Bonjour", options: { ...markdown, topic: { conv, id: 500 } } },
    { text: "Ça va ?", options: { ...markdown, topic: { conv, id: 500 } } },
  ]);
  expect(await s.rows()).toEqual([{ name: "法语", topic: 500, gone_at: null }]);
  expect(p.recorded).toEqual([{ ids: [901], seq: 3 }]);
  expect(p.stages).toEqual([{ stage: "telegram_topic_created", fields: { topic: 500 } }]);
});

test("a send that finds the topic deleted marks it gone, sends nothing elsewhere, gives no port after, and the owner's next message there clears it", async () => {
  // Purpose: prove "message thread not found" sets gone_at with the id kept, logs telegram_topic_gone, leaves the thread with no port, and `route` of that topic clears it.
  const s = await setup();
  const conv = await s.topics.route({ id: 10, name: "法语" });
  const p = portsOver(s);
  p.telegram.fail("Bad Request: message thread not found");
  const result = await p.port(conv)!.send("Bonjour");
  expect(result.ok).toBe(false);
  expect(p.telegram.sends).toEqual([{ text: "Bonjour", options: { ...markdown, topic: { conv, id: 10 } } }]);
  expect(p.api.calls).toEqual([]);
  expect(await s.rows()).toEqual([{ name: "法语", topic: 10, gone_at: AT }]);
  expect(p.stages).toEqual([{ stage: "telegram_topic_gone", fields: { topic: 10 } }]);
  expect(p.port(conv)).toBeUndefined();
  // Any other failed send is only a failed send.
  const other = await s.topics.route({ id: 11, name: "面试" });
  p.telegram.fail("Bad Request: chat not found");
  expect((await p.port(other)!.send("x")).ok).toBe(false);
  expect(s.topics.live(other)).toBe(11);
  // The owner writes in the deleted topic's id again: it lives.
  expect(await s.topics.route({ id: 10 })).toBe(conv);
  expect(await s.rows()).toContainEqual({ name: "法语", topic: 10, gone_at: null });
  expect(p.port(conv)).toBeDefined();
});

test("topics off gives no port", async () => {
  // Purpose: prove the port is absent when `getMe` said topics are off, so nobody reads the thread's turn.
  const s = await setup();
  const conv = await s.open("法语");
  expect(portsOver(s, false).port(conv)).toBeUndefined();
});

test("open with topics on makes exactly one createForumTopic, binds its id and sends nothing", async () => {
  // Purpose: prove the open of a thread starts one create that binds the row and logs `telegram_topic_created`, with no send behind it.
  const s = await setup();
  const conv = await s.open("法语");
  const p = portsOver(s);
  p.open(conv);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(p.api.calls).toEqual([{ method: "createForumTopic", params: { chat_id: 42, name: "法语" } }]);
  expect(p.telegram.sends).toEqual([]);
  expect(await s.rows()).toEqual([{ name: "法语", topic: 500, gone_at: null }]);
  expect(p.stages).toEqual([{ stage: "telegram_topic_created", fields: { topic: 500 } }]);
});

test("an open and a send at once make one create, and the send carries the new topic", async () => {
  // Purpose: prove the create an open starts is shared with a send in flight, so one `createForumTopic` and the send uses its topic.
  const s = await setup();
  const conv = await s.open("法语");
  const p = portsOver(s);
  p.open(conv);
  const result = await p.port(conv)!.send("Bonjour");
  expect(result.ok).toBe(true);
  expect(p.api.calls).toEqual([{ method: "createForumTopic", params: { chat_id: 42, name: "法语" } }]);
  expect(p.telegram.sends).toEqual([{ text: "Bonjour", options: { ...markdown, topic: { conv, id: 500 } } }]);
  expect(await s.rows()).toEqual([{ name: "法语", topic: 500, gone_at: null }]);
});

test("open makes no call with topics off, or for a thread that already has a topic, live or gone", async () => {
  // Purpose: prove the open of a thread makes no `createForumTopic` when topics are off or the thread already has its topic.
  const s = await setup();
  const live = await s.topics.route({ id: 10, name: "法语" });
  const gone = await s.topics.route({ id: 11, name: "面试" });
  await s.topics.gone(gone, AT);
  const off = portsOver(s, false);
  off.open(live);
  const p = portsOver(s);
  p.open(live);
  p.open(gone);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(off.api.calls).toEqual([]);
  expect(p.api.calls).toEqual([]);
});

test("a thread an owner's topic opened gets no second topic: route keeps its own index before apply, so the wired listener finds it", async () => {
  // Purpose: prove the order of `route` — its `keep` before the thread's `apply` — leaves the opened listener a thread that already has its topic.
  const s = await setup();
  const p = portsOver(s);
  s.threads.openedThrough(p.open);
  expect(await s.topics.route({ id: 10, name: "法语", created: true })).toBe("thread:id:1");
  expect(p.api.calls).toEqual([]);
  expect(await s.rows()).toEqual([{ name: "法语", topic: 10, gone_at: null }]);
});

test("a create that fails on open logs telegram_topic_failed, writes no row, and the next send creates the topic", async () => {
  // Purpose: prove a failed create of an opened thread is one stage line and no row, the send still makes the topic, and a thrown create logs the same stage.
  const s = await setup();
  const conv = await s.open("法语");
  const p = portsOver(s, true, fakeApi(undefined, 1));
  p.open(conv);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(p.stages).toEqual([{ stage: "telegram_topic_failed", fields: { reason: "Bad Request: TOPIC_CLOSED" } }]);
  expect(await s.rows()).toEqual([]);
  const result = await p.port(conv)!.send("Bonjour");
  expect(result.ok).toBe(true);
  expect(p.telegram.sends).toEqual([{ text: "Bonjour", options: { ...markdown, topic: { conv, id: 500 } } }]);
  expect(await s.rows()).toEqual([{ name: "法语", topic: 500, gone_at: null }]);
  // A create that throws logs the same stage with the error's message.
  const throwingCalls: { method: string; params: Record<string, unknown> }[] = [];
  const thrown = portsOver(s, true, {
    calls: throwingCalls,
    call: async <T>(method: string, params: object): Promise<ApiResult<T>> => {
      throwingCalls.push({ method, params: params as Record<string, unknown> });
      if (method === "createForumTopic") throw new Error("socket closed");
      return { ok: true, result: {} as T };
    },
  });
  thrown.open(await s.open("面试"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(thrown.stages).toEqual([{ stage: "telegram_topic_failed", fields: { message: "socket closed" } }]);
  expect(thrown.api.calls).toEqual([{ method: "createForumTopic", params: { chat_id: 42, name: "面试" } }]);
  expect(await s.db.database.all("SELECT t.name FROM ha_thread_topics tt JOIN ha_threads t ON t.id = tt.thread_id WHERE t.name = '面试'")).toEqual([]);
});

test("a task of a thread with a live topic has that topic; main's, self's and a thread's with no topic have none", async () => {
  // Purpose: prove `ofTask` reads `ha_tasks.conv` and gives the thread's live topic only.
  const s = await setup();
  const french = await s.topics.route({ id: 10, name: "法语" });
  const interview = await s.open("面试");
  const insert = (id: string, conv: string | null) => s.db.database.run(
    "INSERT INTO ha_tasks (id, project, request_key, objective, constraints, acceptance, state, title, created_at, conv) VALUES (?, 'p', ?, 'o', '[]', '[]', 'running', 't', 1, ?)",
    id, id, conv,
  );
  await insert("t1", french);
  await insert("t2", "telegram");
  await insert("t3", interview);
  await insert("t4", null);
  expect(await s.topics.ofTask("t1")).toEqual({ conv: french, id: 10 });
  expect(await s.topics.ofTask("t2")).toBeUndefined();
  expect(await s.topics.ofTask("t3")).toBeUndefined();
  expect(await s.topics.ofTask("t4")).toBeUndefined();
  await s.topics.gone(french, AT);
  expect(await s.topics.ofTask("t1")).toBeUndefined();
});

test("getMe's topic fields are logged as two booleans, an absent field reads false, and a failed call is topics off", async () => {
  // Purpose: prove `readTopicMode` logs `telegram_topics { enabled, users_create }` from getMe and returns whether topics are on.
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  const onStage = (stage: string, fields?: Record<string, unknown>) => void stages.push(fields === undefined ? { stage } : { stage, fields });
  expect(await readTopicMode(fakeApi(), onStage)).toBe(true);
  expect(await readTopicMode(fakeApi({ id: 1, is_bot: true, first_name: "jarvis" }), onStage)).toBe(false);
  const failing = { call: async <T>(): Promise<ApiResult<T>> => ({ ok: false, status: 500, reason: "HTTP 500" }) };
  expect(await readTopicMode(failing, onStage)).toBe(false);
  expect(stages).toEqual([
    { stage: "telegram_topics", fields: { enabled: true, users_create: true } },
    { stage: "telegram_topics", fields: { enabled: false, users_create: false } },
    { stage: "telegram_topics_failed", fields: { reason: "HTTP 500" } },
  ]);
});

test("a renamed thread's live topic takes the new name; a failed or thrown edit is one telegram_topic_rename line and the rename stands", async () => {
  // Purpose: prove the port's `rename` (k-spaceid-1) calls editForumTopic once with the name now, and a failure only logs.
  const s = await setup();
  const conv = await s.topics.route({ id: 10, name: "法语" });
  const rename = async (name: string) => {
    const { apply } = await s.db.database.transaction((tx) => s.threads.rename(conv, name, tx));
    apply();
  };
  const p = portsOver(s);
  await rename("French");
  p.rename(conv);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(p.api.calls).toEqual([{ method: "editForumTopic", params: { chat_id: 42, message_thread_id: 10, name: "French" } }]);
  expect(p.stages).toEqual([]);
  // A refused edit: one stage line; the thread keeps its new name, key and topic.
  const refused = portsOver(s, true, fakeApi(undefined, 0, "Bad Request: TOPIC_NOT_MODIFIED"));
  await rename("Français");
  refused.rename(conv);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(refused.stages).toEqual([{ stage: "telegram_topic_rename", fields: { topic: 10, reason: "Bad Request: TOPIC_NOT_MODIFIED" } }]);
  expect(s.threads.nameOf(conv)).toBe("Français");
  expect(s.topics.live(conv)).toBe(10);
  expect(await s.rows()).toEqual([{ name: "Français", topic: 10, gone_at: null }]);
  // A thrown edit logs the same stage with the message.
  const thrown = portsOver(s, true, { calls: [], call: async () => { throw new Error("socket closed"); } });
  thrown.rename(conv);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(thrown.stages).toEqual([{ stage: "telegram_topic_rename", fields: { topic: 10, message: "socket closed" } }]);
  // Topics off, or a thread with no live topic: no call.
  const off = portsOver(s, false);
  off.rename(conv);
  const bare = await s.open("面试");
  p.rename(bare);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(off.api.calls).toEqual([]);
  expect(p.api.calls).toHaveLength(1);
});
