// Purpose: compact_conversation checks reset/summary/newest bounds before writing a summary row, returns exact receipts/refusals, enforces SUMMARY_CHARS via schema, and exposes COMPACT_CONVERSATION_DESCRIPTION (k-compact-1).
import { afterEach, expect, test } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { outputText } from "../agent/conversation-fixture";
import { compile } from "@earendil-works/pi-schema";
import { openDb, type OpenedDb } from "../db/open";
import { COMPACT_CONVERSATION_DESCRIPTION, createCompactConversation, SUMMARY_CHARS } from "./compact";
import { append, type Conv, type JournalRow } from "./journal";
import { createThreads } from "./threads";

const AT = Date.parse("2026-11-13T15:00:00Z");
const opened: OpenedDb[] = [];
afterEach(async () => { for (const db of opened.splice(0)) await db.close(); });

const api = {} as ToolExecutionApi;

async function setup(withDefaultClock = false) {
  const db = await openDb(":memory:");
  opened.push(db);
  const tool = createCompactConversation(withDefaultClock ? { database: db.database, threads: createThreads(db.database) } : { database: db.database, threads: createThreads(db.database), now: () => AT });
  const add = (row: Omit<JournalRow, "at">) => db.database.transaction((tx) => append(tx, { ...row, at: AT }));
  const run = async (args: { conversation: Conv; summary: string; through: number }) =>
    outputText(await tool.execute(args, api, BACKGROUND_CONTEXT));
  const summaries = () =>
    db.database.all<{ seq: number; at: number; conv: string; payload: string }>("SELECT seq, at, conv, payload FROM ha_events WHERE kind = 'summary' ORDER BY seq");
  return { db, tool, add, run, summaries };
}

test("each refusal of 3b returns its exact text and writes no summary row", async () => {
  const s = await setup();
  // 1. Conversation has no owner_said, agent_said or wake row after its newest reset.
  await s.add({ kind: "note", conv: "telegram", payload: { text: "ignored" } });
  expect(await s.run({ conversation: "telegram", summary: "s", through: 1 })).toBe("refused: telegram has no lines to stand for.");
  expect(await s.summaries()).toEqual([]);

  // 2. through is not above the newest reset (when lines exist after reset).
  const old = await s.add({ kind: "owner_said", conv: "telegram", payload: { text: "before" } });
  const rst = await s.add({ kind: "reset", conv: "telegram", payload: {} });
  // Empty after reset still hits check 1 first.
  expect(await s.run({ conversation: "telegram", summary: "s", through: old })).toBe("refused: telegram has no lines to stand for.");
  const l1 = await s.add({ kind: "owner_said", conv: "telegram", payload: { text: "hi" } });
  const l2 = await s.add({ kind: "agent_said", conv: "telegram", payload: { full: "hello" } });
  expect(await s.run({ conversation: "telegram", summary: "s", through: rst })).toBe(
    `refused: telegram was reset at line #${rst}; its history starts after that line.`,
  );
  expect(await s.run({ conversation: "telegram", summary: "s", through: old })).toBe(
    `refused: telegram was reset at line #${rst}; its history starts after that line.`,
  );
  expect(await s.summaries()).toEqual([]);

  // 3 & 4. Write a summary through l1, then refuse below l1 and above l2.
  expect(await s.run({ conversation: "telegram", summary: "sum 1", through: l1 })).toBe(
    `kept: the summary of telegram stands for its lines through #${l1}, 1 lines more than before; 1 lines follow it.`,
  );
  const sumCount = (await s.summaries()).length;
  expect(await s.run({ conversation: "telegram", summary: "back", through: l1 - 1 })).toBe(
    `refused: telegram was reset at line #${rst}; its history starts after that line.`,
  );
  // Advance to l2 then try going below l2 (still above reset).
  const newest = await s.add({ kind: "wake", conv: "telegram", payload: { text: "later" } });
  expect(await s.run({ conversation: "telegram", summary: "sum 2", through: l2 })).toBe(
    `kept: the summary of telegram stands for its lines through #${l2}, 1 lines more than before; 1 lines follow it.`,
  );
  expect(await s.run({ conversation: "telegram", summary: "older", through: l1 })).toBe(
    `refused: telegram has a summary through line #${l2}; a new summary reaches at least that line.`,
  );
  const cmd = await s.add({ kind: "command", conv: "telegram", payload: { fact: "non-history command" } });
  expect(await s.run({ conversation: "telegram", summary: "too far", through: cmd })).toBe(
    `refused: the newest line of telegram is #${newest}.`,
  );
  expect(await s.summaries()).toHaveLength(sumCount + 1);
});

test("an accepted call writes one summary row, counts covered and following lines, and accepts through equal to current summary", async () => {
  const s = await setup();
  const s1 = await s.add({ kind: "owner_said", conv: "self", payload: { text: "one" } });
  const s2 = await s.add({ kind: "agent_said", conv: "self", payload: { full: "two" } });
  const s3 = await s.add({ kind: "wake", conv: "self", payload: { text: "three" } });
  expect(await s.run({ conversation: "self", summary: "first summary", through: s2 })).toBe(
    `kept: the summary of self stands for its lines through #${s2}, 2 lines more than before; 1 lines follow it.`,
  );
  // Equal through replaces with 0 more lines covered and 1 following.
  expect(await s.run({ conversation: "self", summary: "refined summary", through: s2 })).toBe(
    `kept: the summary of self stands for its lines through #${s2}, 0 lines more than before; 1 lines follow it.`,
  );
  expect(await s.run({ conversation: "self", summary: "full summary", through: s3 })).toBe(
    `kept: the summary of self stands for its lines through #${s3}, 1 lines more than before; 0 lines follow it.`,
  );
  const rows = await s.summaries();
  expect(rows.map((row) => [row.conv, row.at, JSON.parse(row.payload)])).toEqual([
    ["self", AT, { text: "first summary", through: s2 }],
    ["self", AT, { text: "refined summary", through: s2 }],
    ["self", AT, { text: "full summary", through: s3 }],
  ]);
  expect(s1).toBeLessThan(s2);
});

test("the registered description names chat, schema enforces 3000 chars, and a chat summary uses the default clock", async () => {
  const s = await setup(true);
  expect(s.tool.description).toBe(COMPACT_CONVERSATION_DESCRIPTION);
  expect(s.tool.description).toContain("page, device, telegram, chat");
  expect(SUMMARY_CHARS).toBe(3000);
  const { check } = compile(s.tool.parameters);
  expect(check({ conversation: "page", summary: "x".repeat(SUMMARY_CHARS), through: 1 })).toBe(true);
  expect(check({ conversation: "page", summary: "x".repeat(SUMMARY_CHARS + 1), through: 1 })).toBe(false);
  expect(check({ conversation: "page", summary: "", through: 1 })).toBe(false);
  expect(check({ conversation: "page", summary: "ok", through: 0 })).toBe(false);
  const seq = await s.add({ kind: "owner_said", conv: "chat", payload: { text: "hi" } });
  expect(await s.run({ conversation: "chat", summary: "kept", through: seq })).toBe(
    `kept: the summary of chat stands for its lines through #${seq}, 1 lines more than before; 0 lines follow it.`,
  );
  expect(await s.summaries()).toMatchObject([{ conv: "chat" }]);
});
