// Purpose: conversation_search finds a substring across conversations and in a thread's name, filters to one conversation, never reads widget rows, scrubs secrets, says when nothing matches, and keeps to its limit, per-conversation cap and output budget (k-almatools-1).
import { afterEach, expect, test } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { outputText } from "../agent/conversation-fixture";
import { openDb, type OpenedDb } from "../db/open";
import { append, type JournalRow } from "./journal";
import { createThreads } from "./threads";
import { createConversationSearch, SEARCH_OUTPUT_CHARS } from "./conversation-search";

const opened: OpenedDb[] = [];
afterEach(async () => { for (const db of opened.splice(0)) await db.close(); });

const api = {} as ToolExecutionApi; // The search uses no call state: it is a pure read.
const SECRET = "fake-secret-value-" + "1234567890";

async function setup() {
  const db = await openDb(":memory:");
  opened.push(db);
  const threads = createThreads(db.database);
  const tool = createConversationSearch({ database: db.database, threads, timeZone: "UTC", envValues: () => [SECRET] });
  let minute = 0;
  const add = async (row: Omit<JournalRow, "at">) => db.database.transaction((tx) => append(tx, { ...row, at: Date.UTC(2026, 11, 1, 9, minute++) }));
  const search = async (args: { query: string; conversation?: string; limit?: number }) => outputText(await tool.execute(args, api, BACKGROUND_CONTEXT));
  return { db, threads, add, search };
}

test("a search finds lines in several conversations, newest conversation first, with line ids, stamps and who", async () => {
  const s = await setup();
  await s.add({ kind: "owner_said", conv: "telegram", payload: { text: "Book the Dentist for Friday" } });
  await s.add({ kind: "agent_said", conv: "page", payload: { full: "the dentist is booked" } });
  await s.add({ kind: "note", conv: "self", payload: { to: "self", text: "nothing here" } });
  expect(await s.search({ query: "  DENTIST " })).toBe(
    '2 matching lines in 2 conversations for "DENTIST", newest first. conversation_read with before or after a line id reads the lines around it.\n'
    + "page:\n#2 2026-12-01 09:01 you: the dentist is booked\n"
    + "telegram:\n#1 2026-12-01 09:00 owner: Book the Dentist for Friday");
});

test("a thread's name matches, a conversation filter keeps one conversation, and an unknown thread is refused", async () => {
  const s = await setup();
  const thread = await s.threads.open("french", s.db.database);
  thread.apply();
  await s.add({ kind: "owner_said", conv: thread.conv, payload: { text: "bonjour" } });
  await s.add({ kind: "owner_said", conv: "telegram", payload: { text: "french toast" } });
  const byName = await s.search({ query: "french" });
  expect(byName).toContain("thread:french:\n#1 2026-12-01 09:00 owner: bonjour");
  expect(byName).toContain("telegram:\n#2");
  const only = await s.search({ query: "french", conversation: "telegram" });
  expect(only).toContain("telegram:");
  expect(only).not.toContain("thread:french");
  expect(await s.search({ query: "x", conversation: "thread:nope" })).toStartWith("refused: no thread nope");
});

test("widget rows are never searched, and an empty or missing match says so", async () => {
  const s = await setup();
  await s.add({ kind: "widget", conv: "page", payload: { text: "[widget] chart", widget: { kind: "html", title: "chart", html: "<p>chart</p>" } } });
  expect(await s.search({ query: "chart" })).toBe('No matching conversation lines for "chart".');
  expect(await s.search({ query: "   " })).toBe("refused: query is empty.");
});

test("secrets are scrubbed from snippets, and searching for a secret finds nothing", async () => {
  const s = await setup();
  await s.add({ kind: "owner_said", conv: "telegram", payload: { text: `my key is ${SECRET} ok` } });
  const hit = await s.search({ query: "my key" });
  expect(hit).not.toContain(SECRET);
  expect(hit).toContain("[secret]");
  expect(await s.search({ query: SECRET })).toStartWith("No matching conversation lines");
});

test("a long line is cut to a snippet around the match", async () => {
  const s = await setup();
  await s.add({ kind: "owner_said", conv: "telegram", payload: { text: `${"a ".repeat(300)}needle${" b".repeat(300)}` } });
  const line = (await s.search({ query: "needle" })).split("\n").at(-1)!;
  expect(line).toContain("needle");
  expect(line).toMatch(/owner: \.\.\..*\.\.\.$/);
  expect(line.length).toBeLessThan(320);
});

test("limit bounds conversations, each keeps its 3 newest hits, and the answer stays within the budget", async () => {
  const s = await setup();
  for (const conv of ["page", "device", "telegram", "chat", "self"] as const) {
    for (let i = 0; i < 5; i++) await s.add({ kind: "owner_said", conv, payload: { text: `hit ${conv} ${i}` } });
  }
  const two = await s.search({ query: "hit", limit: 2 });
  expect(two).toStartWith('6 matching lines in 2 conversations for "hit"');
  expect(two).toContain("self:\n#25");
  expect(two).toContain("chat:\n#20");
  expect(two).not.toContain("#22");
  for (let i = 0; i < 60; i++) await s.add({ kind: "owner_said", conv: `thread:id:${i % 20}` as const, payload: { text: `hit ${"z".repeat(600)}` } });
  const big = await s.search({ query: "hit", limit: 20 });
  expect(big.length).toBeLessThanOrEqual(SEARCH_OUTPUT_CHARS);
  expect(big).toContain("[more matches left out: output budget reached]");
});
