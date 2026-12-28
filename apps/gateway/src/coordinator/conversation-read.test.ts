// conversation_read returns the lines of one conversation as one text: the exact format of section 2c, the heard
// text of a cut spoken reply, the refusal of before with after, and the empty text of 2d; a 5000-row conversation
// reads in under 300 ms (k-convread-1).
import { afterEach, expect, test } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { outputText } from "../agent/conversation-fixture";
import { performance } from "node:perf_hooks";
import { openDb, type OpenedDb } from "../db/open";
import { append, type Conv, type JournalRow } from "./journal";
import { createThreads } from "./threads";
import { CONVERSATION_READ_DESCRIPTION, createConversationRead, READ_CHARS } from "./conversation-read";

const opened: OpenedDb[] = [];
afterEach(async () => { for (const db of opened.splice(0)) await db.close(); });

const api = {} as ToolExecutionApi; // The read uses no call state: it is a pure read.

async function setup(clock: () => number = () => 1000, envValues?: () => readonly string[]) {
  const db = await openDb(":memory:");
  opened.push(db);
  const tool = createConversationRead({ database: db.database, threads: createThreads(db.database), timeZone: "UTC", envValues });
  const add = async (row: Omit<JournalRow, "at">) => db.database.transaction((tx) => append(tx, { ...row, at: clock() }));
  const read = async (args: { conversation: Conv; before?: number; after?: number; chars?: number; line?: number; offset?: number }) =>
    outputText(await tool.execute(args, api, BACKGROUND_CONTEXT));
  return { db, tool, add, read };
}

test("the text of a read is the exact format of section 2c, one row of each kind", async () => {
  // Purpose: the tool's one text pins head line, stamps, who names and verbatim text with line breaks.
  // The clock walks a minute per row, from 09:00.
  let minute = 0;
  const stamp = () => { const at = Date.UTC(2026, 10, 13, 9, minute); minute += 1; return at; };
  const s = await setup(stamp);
  await s.add({ kind: "owner_said", conv: "telegram", payload: { text: "我们去新开的那家吃" } });
  await s.add({ kind: "agent_said", conv: "telegram", payload: { full: "booked for seven" } });
  await s.add({ kind: "wake", conv: "telegram", payload: { text: "[wake] timer" } });
  await s.add({ kind: "note", conv: "telegram", payload: { to: "self", text: "a note\nwith two lines" } });
  await s.add({ kind: "command", conv: "telegram", payload: { fact: "the fact of a command" } });
  await s.add({ kind: "summary", conv: "telegram", payload: { text: "earlier summary\ntwo lines", through: 3 } });
  expect(await s.read({ conversation: "telegram" })).toBe(
    "telegram: lines #1 to #6, oldest first. Older lines: no. Newer lines: no.\n"
    + "#1 2026-11-13 09:00 owner: 我们去新开的那家吃\n"
    + "#2 2026-11-13 09:01 you: booked for seven\n"
    + "#3 2026-11-13 09:02 host: [wake] timer\n"
    + "#4 2026-11-13 09:03 note: a note\nwith two lines\n"
    + "#5 2026-11-13 09:04 command: the fact of a command\n"
    + "#6 2026-11-13 09:05 summary through #3: earlier summary\ntwo lines");
});

test("a cut agent_said row shows the heard text, cut with its missing count when chars is smaller", async () => {
  // Purpose: a spoken reply that was cut reads as what the owner heard, and a heard text longer than chars is cut once.
  const s = await setup();
  await s.add({ kind: "agent_said", conv: "device", payload: { reply_to: 1, full: "h".repeat(500), heard: "h".repeat(300), interrupted: true } });
  expect(await s.read({ conversation: "device", chars: 200 })).toBe(
    "device: lines #1 to #1, oldest first. Older lines: no. Newer lines: no.\n"
    + `#1 1970-01-01 00:00 you: ${"h".repeat(200)} [cut: 100 more characters]`);
});

test("before with after is refused", async () => {
  // Purpose: the two positions are one choice; giving both writes nothing and reads nothing.
  const s = await setup();
  await s.add({ kind: "owner_said", conv: "page", payload: { text: "words" } });
  expect(await s.read({ conversation: "page", before: 1, after: 0 })).toBe("refused: give before or after, not both.");
});

test("an empty conversation gives the text of 2d", async () => {
  // Purpose: no line in the conversation states both sides as no.
  const s = await setup();
  await s.add({ kind: "owner_said", conv: "telegram", payload: { text: "not this one" } });
  expect(await s.read({ conversation: "self" })).toBe("self: no lines there. Older lines: no. Newer lines: no.");
});

test("the registered description is CONVERSATION_READ_DESCRIPTION and the default chars is READ_CHARS", async () => {
  // Purpose: the tool's description is the exported constant, the one text both share (K5).
  const { tool } = await setup();
  expect((tool as { description: string }).description).toBe(CONVERSATION_READ_DESCRIPTION);
  expect(READ_CHARS).toBe(4000);
});

test("conversation_read advertises chat and reads its own history", async () => {
  const s = await setup();
  await s.add({ kind: "owner_said", conv: "chat", payload: { text: "typed on the page" } });
  expect(s.tool.description).toContain("page, device, telegram, chat");
  const output = await s.read({ conversation: "chat" });
  expect(output).toStartWith("chat: lines #1 to #1");
  expect(output).toContain("owner: typed on the page");
});

test("one read of a conversation of 5000 rows returns in under 300 ms", async () => {
  // Purpose: rule 2 of section 2a: the read is one index range read on the gateway's own store.
  const s = await setup();
  await s.db.database.transaction(async (tx) => {
    for (let index = 0; index < 5000; index += 1) {
      await append(tx, { at: 1000 + index, kind: "owner_said", conv: "page", payload: { text: `line ${index} of the page conversation` } });
    }
  });
  const started = performance.now();
  const text = await s.read({ conversation: "page" });
  const elapsed = performance.now() - started;
  expect(text.startsWith("page: lines #")).toBe(true);
  expect(elapsed).toBeLessThan(300);
});

test("a bot's line is named by the bot and the butler's stays you (k-bot-1)", async () => {
  // Purpose: prove the journal's lines carry an agent row's speaker and the read names the line by it.
  const s = await setup(() => Date.UTC(2026, 10, 13, 9, 0));
  const said = await s.add({ kind: "owner_said", conv: "telegram", payload: { text: "早" } });
  await s.add({ kind: "agent_said", conv: "telegram", payload: { full: "salut", reply_to: said, speaker: "法语老师" } });
  await s.add({ kind: "agent_said", conv: "telegram", payload: { full: "bonjour", reply_to: said } });
  expect(await s.read({ conversation: "telegram" })).toBe(
    "telegram: lines #1 to #3, oldest first. Older lines: no. Newer lines: no.\n"
    + "#1 2026-11-13 09:00 owner: 早\n"
    + "#2 2026-11-13 09:00 法语老师: salut\n"
    + "#3 2026-11-13 09:00 you: bonjour",
  );
});

const SECRET = "zq-secret-value-0123456789abcdef";

test("envValues scrubs a range read, and a secret across the chars cut never leaks in part (k-archive-read-1)", async () => {
  // Purpose: K12: scrubbing runs on the whole line before the cut, so no prefix of a secret survives the cut.
  const s = await setup(() => 1000, () => [SECRET]);
  await s.add({ kind: "owner_said", conv: "page", payload: { text: `my key is ${SECRET}` } });
  const plain = await s.read({ conversation: "page" });
  expect(plain).toContain("owner: my key is [secret]");
  expect(plain).not.toContain(SECRET);
  await s.add({ kind: "owner_said", conv: "telegram", payload: { text: `${"a".repeat(190)}${SECRET}${"b".repeat(100)}` } });
  const cut = await s.read({ conversation: "telegram", chars: 200 });
  expect(cut).toContain(`${"a".repeat(190)}[secret]bb [cut: 98 more characters]`);
  expect(cut).not.toContain(SECRET.slice(0, 6));
});

test("line with offset recovers a 20000-character line in sequential reads, scrubbed, and refuses wrong use (k-archive-read-1)", async () => {
  // Purpose: one oversized line reads back whole through line and offset; the position rules and the row scope hold.
  const s = await setup(() => 1000, () => [SECRET]);
  const long = `${"x".repeat(10000)}${SECRET}${"y".repeat(9968)}`;
  expect(long.length).toBe(20000);
  const seq = await s.add({ kind: "owner_said", conv: "page", payload: { text: long } });
  const scrubbed = long.replace(SECRET, "[secret]");
  const first = await s.read({ conversation: "page", line: seq, chars: 12000 });
  const firstHead = `page: line #${seq}, characters 0-12000 of ${scrubbed.length}. Use line=${seq} offset=12000 to continue.`;
  expect(first.split("\n")[0]).toBe(firstHead);
  const second = await s.read({ conversation: "page", line: seq, offset: 12000, chars: 12000 });
  expect(second.split("\n")[0]).toBe(`page: line #${seq}, characters 12000-${scrubbed.length} of ${scrubbed.length}.`);
  const bodyOf = (out: string) => out.slice(out.indexOf("owner: ") + "owner: ".length);
  expect(bodyOf(first) + bodyOf(second)).toBe(scrubbed);
  expect(first + second).not.toContain(SECRET);
  expect(await s.read({ conversation: "page", line: seq, before: 5 })).toBe("refused: give line, or before or after, not both.");
  expect(await s.read({ conversation: "page", line: seq, after: 0 })).toBe("refused: give line, or before or after, not both.");
  expect(await s.read({ conversation: "page", offset: 10 })).toBe("refused: offset goes with line.");
  const widget = await s.add({ kind: "widget", conv: "page", payload: { text: "a widget" } });
  expect(await s.read({ conversation: "page", line: widget })).toBe(`refused: line #${widget} was not found in page.`);
  const other = await s.add({ kind: "owner_said", conv: "telegram", payload: { text: "another conversation" } });
  expect(await s.read({ conversation: "page", line: other })).toBe(`refused: line #${other} was not found in page.`);
});
