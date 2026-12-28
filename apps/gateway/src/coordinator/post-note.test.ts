// post_note writes its rows once per call, refuses self-notes, opens threads, and carries the chain count and owner words only when starting a turn.
import { afterEach, expect, test } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { outputText } from "../agent/conversation-fixture";
import { openDb, type OpenedDb } from "../db/open";
import { claimOwnerWords, clearOwnerWords, recentOwnerWords, recordOwnerWords } from "../executor/owner-words";
import { createNotifier } from "../reach/notify";
import type { Notification } from "../types";
import { CHAIN_REFUSAL, chainOf } from "./chain";
import { append, type Conv } from "./journal";
import { createPostNote } from "./post-note";
import { createRegistry, defineExtension } from "@earendil-works/pi-durable";
import { createToolRuntime } from "../controller/tool-runtime";
import { createThreads, type Threads } from "./threads";

/** 2026-11-13 14:05 UTC, outside the quiet hours below. */
const AT = Date.parse("2026-11-13T14:05:00Z");
const opened: OpenedDb[] = [];
afterEach(async () => {
  clearOwnerWords();
  for (const db of opened.splice(0)) await db.close();
});

// The tool reads only `callId` and `conversationId`; the rest of the API belongs to the harness.
const apiIn = (threads: Threads, callId: string, conv: Conv) => ({ callId, conversationId: threads.conversationId(conv) }) as unknown as ToolExecutionApi;

async function setup() {
  const db = await openDb(":memory:");
  opened.push(db);
  const notifier = createNotifier({ database: db.database, now: () => AT, quiet: { start: "22:00", end: "08:00", timeZone: "UTC" } });
  const announced: Notification[] = [];
  const threads = createThreads(db.database, () => AT);
  await threads.load();
  const tool = createPostNote({ database: db.database, notifier, threads, announce: (row) => { announced.push(row); }, now: () => AT, timeZone: "UTC" });
  const run = async (callId: string, conv: Conv, args: { to: string; text: string }) =>
    outputText(await tool.execute(args, apiIn(threads, callId, conv), BACKGROUND_CONTEXT));
  const rows = () => db.database.all<{ id: string; task: string; kind: string; conv: string | null; payload: string }>("SELECT id, task, kind, conv, payload FROM ha_notifications");
  const notes = () => db.database.all<{ conv: string; payload: string }>("SELECT conv, payload FROM ha_events WHERE kind = 'note'");
  return { db, notifier, threads, tool, announced, run, rows, notes };
}

test("one call writes one outbox row with conv = to and one journal note row, and announces the row", async () => {
  const s = await setup();
  expect(await s.run("7:1", "self", { to: "telegram", text: "告诉主人：书已下好。" })).toBe("applied: the note is queued for telegram.");
  const rows = await s.rows();
  expect(rows.map((row) => [row.id, row.task, row.kind, row.conv])).toEqual([["note-self-7:1", "note:self:7:1", "note", "telegram"]]);
  expect(JSON.parse(rows[0]!.payload).text).toBe("[note] You wrote this in your conversation self, at 14:05:\n告诉主人：书已下好。");
  expect((await s.notes()).map((row) => [row.conv, JSON.parse(row.payload)])).toEqual([
    ["self", { to: "telegram", text: "告诉主人：书已下好。", row: "note-self-7:1" }],
  ]);
  expect(s.announced.map((row) => row.id)).toEqual(["note-self-7:1"]);
});

test("post_note advertises chat and queues the note there with no chain hop", async () => {
  const s = await setup();
  expect(s.tool.description).toContain("chat, your text conversation with the owner on the page on the Mac");
  expect(await s.run("7:2", "self", { to: "chat", text: "The report is ready." })).toBe("applied: the note is queued for chat.");
  expect(s.announced).toHaveLength(1);
  expect(await s.notifier.get("note-self-7:2")).toMatchObject({ conv: "chat", kind: "note", hop: 0 });
});

test("the same call id twice gives one row, one journal row and the same receipt", async () => {
  const s = await setup();
  const first = await s.run("3:2", "telegram", { to: "self", text: "remember this" });
  const second = await s.run("3:2", "telegram", { to: "self", text: "remember this" });
  expect(second).toBe(first);
  expect(await s.rows()).toHaveLength(1);
  expect(await s.notes()).toHaveLength(1);
  expect(s.announced).toHaveLength(1);
});

test("a note to the calling conversation is refused and writes nothing", async () => {
  const s = await setup();
  expect(await s.run("1:1", "self", { to: "self", text: "loop" })).toBe("refused: this turn runs in self; a note goes to another conversation.");
  expect(await s.rows()).toEqual([]);
  expect(await s.notes()).toEqual([]);
  expect(s.announced).toEqual([]);
});

test("the row and the journal row are written both or neither", async () => {
  const s = await setup();
  await s.db.database.run("CREATE TRIGGER reject_note BEFORE INSERT ON ha_events WHEN NEW.kind = 'note' BEGIN SELECT RAISE(ABORT, 'fixture journal failure'); END");
  await expect(s.run("2:1", "self", { to: "telegram", text: "x" })).rejects.toThrow("fixture journal failure");
  expect(await s.rows()).toEqual([]);
  expect(s.announced).toEqual([]);
});

test("a note to thread:法语 opens the thread and queues one row whose conv is the thread", async () => {
  const s = await setup();
  expect(await s.run("4:1", "telegram", { to: "thread:法语", text: "每天练习" })).toBe("applied: the note is queued for thread:法语.");
  // The row and the journal carry the thread's key (k-spaceid-1); the receipt names it by its name.
  expect((await s.rows()).map((row) => row.conv)).toEqual(["thread:id:1"]);
  expect((await s.notes()).map((row) => JSON.parse(row.payload).to)).toEqual(["thread:id:1"]);
  expect(await s.db.database.all("SELECT name, created_at FROM ha_threads")).toEqual([{ name: "法语", created_at: AT }]);
  expect(s.threads.keyOf("法语")).toBe("thread:id:1");
  expect(s.announced.map((row) => row.id)).toEqual(["note-telegram-4:1"]);
});

test("a replayed note to a new thread writes no row twice", async () => {
  const s = await setup();
  const first = await s.run("5:1", "self", { to: "thread:法语", text: "x" });
  expect(await s.run("5:1", "self", { to: "thread:法语", text: "x" })).toBe(first);
  expect(await s.rows()).toHaveLength(1);
  expect(await s.notes()).toHaveLength(1);
  expect(await s.db.database.all("SELECT name FROM ha_threads")).toHaveLength(1);
  expect(s.announced).toHaveLength(1);
});

test("only a new note starting a turn carries owner words (d-ownerwords-1)", async () => {
  clearOwnerWords();
  const s = await setup();
  recordOwnerWords("telegram", "first request");
  recordOwnerWords("telegram", "second request");
  const note = { to: "thread:x", text: "take this task" };
  const receipt = await s.run("5:1", "telegram", note);
  expect(receipt).toBe("applied: the note is queued for thread:x.");
  expect(await s.run("5:1", "telegram", note)).toBe(receipt);
  claimOwnerWords("thread-task", s.threads.keyOf("x")!);
  expect(recentOwnerWords("thread-task")).toEqual(["first request", "second request"]);

  expect(await s.run("5:2", "telegram", { to: "page", text: "status update" })).toBe("applied: the note is queued for page.");
  claimOwnerWords("page-task", "page");
  expect(recentOwnerWords("page-task")).toEqual([]);
});

test("a thread name that breaks the name rule is refused and opens nothing", async () => {
  const s = await setup();
  expect(await s.run("6:1", "self", { to: "thread:a/b", text: "x" })).toStartWith("refused: a thread name is 1 to 40 characters");
  expect(await s.rows()).toEqual([]);
  expect(await s.db.database.all("SELECT name FROM ha_threads")).toEqual([]);
});

test("a note from a thread to itself is refused", async () => {
  const s = await setup();
  await s.run("8:1", "self", { to: "thread:法语", text: "open" });
  expect(await s.run("9:1", s.threads.keyOf("法语")!, { to: "thread:法语", text: "loop" })).toBe("refused: this turn runs in thread:法语; a note goes to another conversation.");
  expect(await s.rows()).toHaveLength(1);
});

test("a note from a thread names it thread:<name> in its text, and a key given as to is refused by the name rule (k-spaceid-1)", async () => {
  // Purpose: prove the note's text names the calling thread by its name, never its key, and a key cannot address a thread.
  const s = await setup();
  await s.run("8:1", "self", { to: "thread:法语", text: "open" });
  const conv = s.threads.keyOf("法语")!;
  expect(await s.run("9:1", conv, { to: "telegram", text: "练习完了" })).toBe("applied: the note is queued for telegram.");
  const row = (await s.rows()).find((one) => one.id === `note-${conv}-9:1`);
  expect(JSON.parse(row!.payload).text).toBe("[note] You wrote this in your conversation thread:法语, at 14:05:\n练习完了");
  expect(await s.run("10:1", "self", { to: conv, text: "x" })).toStartWith("refused: a thread name is 1 to 40 characters");
  expect(await s.rows()).toHaveLength(2);
});

/** The trigger of the turn a call runs in (k-hop-1): a `wake` row at a chosen seq, with or without a count. */
const wakeAt = (s: Awaited<ReturnType<typeof setup>>, seq: number, hop: number) =>
  s.db.database.run(
    "INSERT INTO ha_events (seq, at, kind, conv, payload) VALUES (?, ?, 'wake', 'self', ?)",
    seq,
    AT,
    JSON.stringify({ rows: [`n-${seq}`], text: "[wake] the chain", ...(hop > 0 ? { hop } : {}) }),
  );

test("a note to self from a turn whose trigger is a wake row with hop 99 is queued with hop 100 (k-hop-1)", async () => {
  // Purpose: the note that starts the next turn of a chain carries the chain's next count.
  const s = await setup();
  await wakeAt(s, 99, 99);
  expect(await s.run("99:1", "telegram", { to: "self", text: "next of the chain" })).toBe("applied: the note is queued for self.");
  expect((await s.rows()).map((row) => [row.id, row.conv])).toEqual([["note-telegram-99:1", "self"]]);
  expect((await s.notifier.get("note-telegram-99:1"))?.hop).toBe(100);
});

test("a note to self or a thread from a trigger with hop 100 returns exactly CHAIN_REFUSAL and writes nothing (k-hop-1)", async () => {
  // Purpose: the row that would start the 101st turn of a chain is refused before any write: no
  // outbox row, no journal note row, no thread opened.
  const s = await setup();
  await wakeAt(s, 100, 100);
  expect(await s.run("100:1", "telegram", { to: "self", text: "one more" })).toBe(CHAIN_REFUSAL);
  expect(await s.run("100:2", "telegram", { to: "thread:法语", text: "one more" })).toBe(CHAIN_REFUSAL);
  expect(await s.rows()).toEqual([]);
  expect(await s.notes()).toEqual([]);
  expect(await s.db.database.all("SELECT name FROM ha_threads")).toEqual([]);
  expect(s.announced).toEqual([]);
});

test("a note to telegram from a trigger with hop 100 is queued (k-hop-1)", async () => {
  // Purpose: a note the owner reads starts no turn, so the cap never refuses it and it carries no count.
  const s = await setup();
  await wakeAt(s, 100, 100);
  expect(await s.run("100:1", "self", { to: "telegram", text: "owner words" })).toBe("applied: the note is queued for telegram.");
  expect((await s.rows()).map((row) => [row.id, row.conv])).toEqual([["note-self-100:1", "telegram"]]);
  expect((await s.notifier.get("note-self-100:1"))?.hop).toBe(0);
});

test("a note from an owner turn is queued with hop 1 (k-hop-1)", async () => {
  // Purpose: an owner message begins a chain at 0, so the first note the owner's turn writes counts 1.
  const s = await setup();
  await s.db.database.run(
    "INSERT INTO ha_events (seq, at, kind, conv, payload) VALUES (7, ?, 'owner_said', 'telegram', ?)",
    AT,
    JSON.stringify({ text: "the owner's words" }),
  );
  expect(await s.run("7:1", "telegram", { to: "self", text: "first of the chain" })).toBe("applied: the note is queued for self.");
  expect((await s.notifier.get("note-telegram-7:1"))?.hop).toBe(1);
});
test("two bots answering one owner message each queue their own note, and a rerun of one call adds none (evo-0a)", async () => {
  // Purpose: the call id names who calls, so the second bot's call 1 is not read as a replay of the first's.
  const s = await setup();
  const seq = await append(s.db.database, { at: AT, kind: "owner_said", conv: "telegram", payload: { text: "both of you" } });
  const registry = createRegistry();
  registry.install(defineExtension({ name: "notes", tools: [s.tool] }));
  const runtime = createToolRuntime({ openQuestions: async () => new Map(), registry, threads: s.threads, rootDeferred: async () => [], createTask: () => Promise.reject(new Error("no task")) });
  const note = async (identity: string, text: string) =>
    (await runtime.forTurn("telegram", seq, undefined, identity)).run({ type: "toolCall", id: "n", name: "post_note", arguments: { to: "self", text } }, 1);
  const first = await note("a", "from a");
  const second = await note("b c:d", "from b");
  expect([first.isError, second.isError]).toEqual([false, false]);
  expect((await s.rows()).map((row) => row.id).sort()).toEqual([`note-telegram-${seq}:bot:a:1`, `note-telegram-${seq}:bot:b%20c%3Ad:1`]);
  expect(await note("a", "from a")).toEqual(first);
  expect(await s.rows()).toHaveLength(2);
  expect(await s.notes()).toHaveLength(2);
});

test("the butler's call id is unchanged, and a bot's still names its wake row for the chain count (evo-0a)", async () => {
  // Purpose: every reader takes the seq before the first `:`, so the hop survives a bot's longer id.
  const s = await setup();
  const wake = await append(s.db.database, { at: AT, kind: "wake", conv: "telegram", payload: { rows: ["n-1"], text: "[wake]", hop: 7 } });
  const registry = createRegistry();
  registry.install(defineExtension({ name: "notes", tools: [s.tool] }));
  const runtime = createToolRuntime({ openQuestions: async () => new Map(), registry, threads: s.threads, rootDeferred: async () => [], createTask: () => Promise.reject(new Error("no task")) });
  for (const identity of [undefined, "butler"]) {
    await (await runtime.forTurn("telegram", wake, undefined, identity)).run({ type: "toolCall", id: "n", name: "post_note", arguments: { to: "self", text: "x" } }, 1);
  }
  expect((await s.rows()).map((row) => row.id)).toEqual([`note-telegram-${wake}:1`]);
  expect(await chainOf(s.db.database, `${wake}:bot:a:1`)).toBe(7);
});
