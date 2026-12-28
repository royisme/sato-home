// The threads (k-thread-1): name rules, unique rows, stable ids, rollback and history, the fixed `chat` address (k-pagemain-1), and a key apart from the name with its rename (k-spaceid-1).
import { afterEach, expect, test } from "bun:test";
import { openDb, type OpenedDb } from "../db/open";
import { createIntake } from "./intake";
import { createJournal, type Conv } from "./journal";
import { convNamed, createThreads, THREAD_NAME_RULE, threadName } from "./threads";

const AT = Date.parse("2026-11-16T09:00:00Z");
const opened: OpenedDb[] = [];
afterEach(async () => { for (const db of opened.splice(0)) await db.close(); });

async function setup() {
  const db = await openDb(":memory:");
  opened.push(db);
  const threads = createThreads(db.database, () => AT);
  await threads.load();
  const open = async (name: string) => {
    const result = await db.database.transaction((tx) => threads.open(name, tx));
    result.apply();
    return result.conv;
  };
  return { db, threads, open };
}

test("the name rule passes any script and refuses a separator, a leading dot, a colon, 41 characters and an empty name", () => {
  // Purpose: prove the name rule keeps the names a thread takes and refuses the ones that cannot be one.
  expect(threadName("法语")).toEqual({ name: "法语" });
  expect(threadName("  job interview-2 ")).toEqual({ name: "job interview-2" });
  for (const bad of ["a/b", "a\\b", "..x", "a:b", "x".repeat(41), "", "   ", "a\nb", "a b"]) {
    expect("refused" in threadName(bad)).toBe(true);
  }
  expect(threadName("语".repeat(40))).toEqual({ name: "语".repeat(40) });
});

test("open twice gives one row, and list gives the name and creation time oldest first", async () => {
  // Purpose: prove one name is one row however often it opens, and `list` gives them oldest first.
  const s = await setup();
  expect(await s.open("法语")).toBe("thread:id:1");
  expect(await s.open("法语")).toBe("thread:id:1");
  await s.open("面试");
  expect(await s.db.database.all("SELECT name FROM ha_threads ORDER BY id")).toEqual([{ name: "法语" }, { name: "面试" }]);
  expect(s.threads.list()).toEqual([
    { conv: "thread:id:1", name: "法语", createdAt: AT },
    { conv: "thread:id:2", name: "面试", createdAt: AT },
  ]);
});

test("a restart reads the same ids, and convOf inverts conversationId for the fixed conversations and a thread", async () => {
  // Purpose: prove a thread's conversation id comes from its row and survives a restart, and the fixed conversations keep theirs.
  const s = await setup();
  await s.open("法语");
  const again = createThreads(s.db.database);
  await again.load();
  const convs: Conv[] = ["page", "device", "telegram", "self", "chat", "thread:id:1"];
  expect(convs.map((conv) => again.conversationId(conv))).toEqual(convs.map((conv) => s.threads.conversationId(conv)));
  expect(convs.map((conv) => Number(s.threads.conversationId(conv)))).toEqual([-1, -2, -3, -4, -5, -1001]);
  for (const conv of convs) expect(again.convOf(again.conversationId(conv))).toBe(conv);
  expect(again.convOf(-1002 as never)).toBeUndefined();
  expect(again.convOf(7 as never)).toBeUndefined();
});

test("convNamed addresses chat by its fixed name, a thread by its name, and refuses a key", () => {
  // Purpose: prove a tool's argument names a thread by its name, and a key that leaked into a text is refused by the name rule.
  expect(convNamed("chat")).toEqual({ conv: "chat" });
  expect(convNamed("thread:法语")).toEqual({ name: "法语" });
  expect(convNamed("thread:id:4")).toEqual({ refused: THREAD_NAME_RULE });
});

test("label and nameOf give a thread's name for its key, and existing finds a thread by its name and refuses its key (k-spaceid-1)", async () => {
  // Purpose: prove the key never reaches a text: the agent reads thread:<name>, and a key passed back as text addresses nothing.
  const s = await setup();
  const conv = await s.open("法语");
  expect(conv).toBe("thread:id:1");
  expect(s.threads.label(conv)).toBe("thread:法语");
  expect(s.threads.label("telegram")).toBe("telegram");
  expect(s.threads.label("thread:id:9")).toBe("thread:id:9");
  expect(s.threads.nameOf(conv)).toBe("法语");
  expect(s.threads.nameOf("chat")).toBeUndefined();
  expect(s.threads.keyOf("法语")).toBe(conv);
  expect(s.threads.existing("thread:法语")).toEqual({ conv });
  expect(s.threads.existing("thread:id:1")).toEqual({ refused: THREAD_NAME_RULE });
  expect(s.threads.existing("thread:面试")).toEqual({ refused: "no thread 面试; your threads: thread:法语" });
});

test("a rename keeps the key and moves the name in the index only after apply; a rolled-back rename changes nothing (k-spaceid-1)", async () => {
  // Purpose: prove a rename changes the row's name and nothing that names the thread by its key, and tells the renamed listener once.
  const s = await setup();
  const conv = await s.open("法语");
  const heard: string[] = [];
  s.threads.renamedThrough((renamed) => void heard.push(renamed));
  await expect(s.db.database.transaction(async (tx) => {
    await s.threads.rename(conv, "French", tx);
    throw new Error("fixture rollback");
  })).rejects.toThrow("fixture rollback");
  expect(await s.db.database.all("SELECT id, name FROM ha_threads")).toEqual([{ id: 1, name: "法语" }]);
  expect(s.threads.label(conv)).toBe("thread:法语");
  const { apply } = await s.db.database.transaction((tx) => s.threads.rename(conv, "French", tx));
  expect(s.threads.keyOf("French")).toBeUndefined();
  apply();
  expect(heard).toEqual([conv]);
  expect(s.threads.label(conv)).toBe("thread:French");
  expect(s.threads.keyOf("French")).toBe(conv);
  expect(s.threads.keyOf("法语")).toBeUndefined();
  expect(Number(s.threads.conversationId(conv))).toBe(-1001);
  // The old name is free: an open of it is a new thread with a new key.
  expect(await s.open("法语")).toBe("thread:id:2");
  const again = createThreads(s.db.database);
  await again.load();
  expect(again.list().map((thread) => [thread.conv, thread.name])).toEqual([["thread:id:1", "French"], ["thread:id:2", "法语"]]);
});

test("an open whose transaction rolls back leaves no row and no thread", async () => {
  // Purpose: prove a rolled-back open writes nothing, and the opened listener (k-tgopen-1) hears nothing when `apply` never runs.
  const s = await setup();
  const heard: string[] = [];
  s.threads.openedThrough((conv) => void heard.push(conv));
  await expect(s.db.database.transaction(async (tx) => {
    await s.threads.open("法语", tx);
    throw new Error("fixture rollback");
  })).rejects.toThrow("fixture rollback");
  expect(s.threads.keyOf("法语")).toBeUndefined();
  expect(await s.db.database.all("SELECT name FROM ha_threads")).toEqual([]);
  expect(s.threads.list()).toEqual([]);
  expect(heard).toEqual([]);
});

test("the opened listener hears a new thread once after apply, and nothing for an indexed name, a load, or an open from before the listener", async () => {
  // Purpose: prove `openedThrough` is told a thread opened on the new-row branch of `apply` alone, and never otherwise.
  const s = await setup();
  // Before the listener is given, an open throws nothing and tells nobody.
  expect(await s.open("旧")).toBe("thread:id:1");
  const heard: string[] = [];
  s.threads.openedThrough((conv) => void heard.push(conv));
  expect(heard).toEqual([]);
  expect(await s.open("法语")).toBe("thread:id:2");
  expect(heard).toEqual(["thread:id:2"]);
  // A name already indexed calls nothing.
  expect(await s.open("法语")).toBe("thread:id:2");
  expect(heard).toEqual(["thread:id:2"]);
  // `load` calls nothing: a restart's rows are no thread opening.
  const again = createThreads(s.db.database, () => AT);
  const heardOnLoad: string[] = [];
  again.openedThrough((conv) => void heardOnLoad.push(conv));
  await again.load();
  expect(heardOnLoad).toEqual([]);
});

test("after an owner turn in a thread through intake, journal.lines of the thread returns its line with no turn running", async () => {
  // Purpose: prove a thread is a conversation the journal reads with no turn of it running.
  const s = await setup();
  const conv = await s.open("法语");
  const journal = createJournal(s.db.database);
  const intake = createIntake({
    journal,
    talk: async function* (input) {
      yield "好";
      await journal.add({ kind: "agent_said", conv: input.conv, payload: { reply_to: input.seq, full: "好", heard: "好", interrupted: false } });
    },
  });
  for await (const _ of intake.owner(conv, "今天学了十个词")) { /* the reply is not what this test reads */ }
  const { rows } = await journal.lines(conv, {}, 4000);
  expect(rows.map((row) => row.text)).toContain("今天学了十个词");
  expect((await journal.lines("telegram", {}, 4000)).rows).toEqual([]);
});
