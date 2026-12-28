// The step-boundary clearer (k-turnclear-1) leaves L0-L3 and the newest results whole, clears only past the trigger and
// only when a step reclaims enough, moves its frontier forward only, and keeps every placeholder byte-identical; with an
// overflow store a cleared result is saved once and its placeholder names the file (k-toolrepair-1).
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOverflowStore } from "../agent/overflow-store";
import type { Message } from "@earendil-works/pi-ai";
import {
  CLEAR_KEEP_RECENT, CLEAR_MIN_RESULT_CHARS, CLEAR_MIN_SAVINGS_CHARS, CLEAR_TRIGGER_CHARS, createTurnClearer,
} from "./turn-clear";

const TRACE = "turns/telegram/7.jsonl";

const user = (text: string): Message => ({ role: "user", content: text, timestamp: 0 });
const result = (id: string, chars: number, tool = "lookup"): Message => ({
  role: "toolResult", toolCallId: id, toolName: tool, content: [{ type: "text", text: "x".repeat(chars) }], isError: false, timestamp: 0,
});
/** The turn's start: system, two history lines and the trigger, so `baseMessageCount` is 4. */
const base = (): Message[] => [
  { role: "system", content: "SYSTEM", timestamp: 0 },
  user("old ".repeat(10_000)),
  { role: "toolResult", toolCallId: "h", toolName: "lookup", content: [{ type: "text", text: "y".repeat(30_000) }], isError: false, timestamp: 0 },
  user("trigger"),
];
const textOf = (message: Message): string =>
  message.role === "toolResult" ? message.content.map((block) => (block.type === "text" ? block.text : "")).join("") : "";
const line = (id: string, chars: number) => `[cleared tool result: call=${id}, tool=lookup, chars=${chars}, trace=${TRACE}]`;

test("the calibrated constants are the item's", () => {
  expect([CLEAR_TRIGGER_CHARS, CLEAR_KEEP_RECENT, CLEAR_MIN_RESULT_CHARS, CLEAR_MIN_SAVINGS_CHARS]).toEqual([48_000, 3, 600, 16_000]);
});

test("below the trigger nothing is cleared, and L0-L3 is never touched even when large", () => {
  const clearer = createTurnClearer({ baseMessageCount: 4, tracePath: TRACE });
  const messages = [...base(), result("a", 20_000), result("b", 20_000), result("c", 1_000), result("d", 1_000)];
  const step = clearer.prepare(messages);
  expect(step.newlyCleared).toBe(0);
  expect(step.totalL4Chars).toBe(42_000);
  expect(step.messages).toEqual(messages);
  expect(clearer.clearedLines()).toEqual([]);
});

test("past the trigger the older results are cleared, the newest 3 and short ones stay, L0-L3 stays", () => {
  const clearer = createTurnClearer({ baseMessageCount: 4, tracePath: TRACE });
  const start = base();
  const messages = [...start, result("a", 20_000), result("s", 500), result("b", 20_000), result("c", 5_000), result("d", 5_000), result("e", 5_000)];
  const step = clearer.prepare(messages);
  expect(step.newlyCleared).toBe(2);
  expect(step.clearedCount).toBe(2);
  expect(step.messages.slice(0, 4)).toEqual(start);
  expect(textOf(step.messages[4]!)).toBe(line("a", 20_000));
  expect(textOf(step.messages[5]!)).toBe("x".repeat(500));
  expect(textOf(step.messages[6]!)).toBe(line("b", 20_000));
  expect(step.messages.slice(7)).toEqual(messages.slice(7));
  expect(step.totalL4Chars).toBe(500 + 15_000 + 2 * line("a", 20_000).length);
  expect(clearer.clearedLines()).toEqual([line("a", 20_000), line("b", 20_000)]);
  expect(messages[4]).toEqual(result("a", 20_000));
});

test("a step that reclaims less than the minimum moves no frontier, and a later step can still clear those results", () => {
  const clearer = createTurnClearer({ baseMessageCount: 4, tracePath: TRACE });
  // 15,000 chars could go, which is under 16,000 net savings.
  const first = [...base(), result("a", 15_000), result("b", 12_000), result("c", 12_000), result("d", 12_000)];
  expect(clearer.prepare(first).newlyCleared).toBe(0);
  const second = [...first, result("e", 12_000)];
  const step = clearer.prepare(second);
  expect(step.newlyCleared).toBe(2);
  expect(clearer.clearedLines()).toEqual([line("a", 15_000), line("b", 12_000)]);
});

test("the frontier moves forward only; placeholders stay byte-identical and a result left whole behind it stays whole", () => {
  const clearer = createTurnClearer({ baseMessageCount: 4, tracePath: TRACE });
  const round1 = [...base(), result("a", 30_000), result("s", 500), result("b", 10_000), result("c", 10_000), result("d", 10_000)];
  const step1 = clearer.prepare(round1);
  expect(step1.newlyCleared).toBe(1);
  // The loop keeps the cleared messages; the next round adds results behind them.
  const round2 = [...step1.messages, result("e", 5_000), result("f", 5_000)];
  const step2 = clearer.prepare(round2);
  expect(step2.newlyCleared).toBe(0);
  expect(step2.messages).toEqual(round2);
  // Given the original messages again, the frozen placeholder is applied with the same bytes.
  const step3 = clearer.prepare([...round1, result("e", 5_000), result("f", 5_000), result("g", 10_000)]);
  expect(textOf(step3.messages[4]!)).toBe(textOf(step1.messages[4]!));
  expect(textOf(step3.messages[5]!)).toBe("x".repeat(500));
  expect(step3.newlyCleared).toBe(3);
  expect(clearer.clearedLines()).toEqual([line("a", 30_000), line("b", 10_000), line("c", 10_000), line("d", 10_000)]);
  const step4 = clearer.prepare(step3.messages);
  expect(step4.messages).toEqual(step3.messages);
  expect(step4.newlyCleared).toBe(0);
});

test("a placeholder names the call, the tool, the original length and the trace, and keeps non-text blocks", () => {
  const clearer = createTurnClearer({ baseMessageCount: 1, tracePath: TRACE, triggerChars: 10, keepRecent: 1, minResultChars: 10, minSavingsChars: 10 });
  const image: Message = {
    role: "toolResult", toolCallId: "7-1", toolName: "read_file", isError: false, timestamp: 0,
    content: [{ type: "image", data: "AAAA", mimeType: "image/png" }, { type: "text", text: "a".repeat(400) }, { type: "text", text: "b".repeat(100) }],
  };
  const step = clearer.prepare([user("trigger"), image, result("7-2", 50)]);
  const cleared = step.messages[1]!;
  expect(cleared.role === "toolResult" ? cleared.content : undefined).toEqual([
    { type: "image", data: "AAAA", mimeType: "image/png" },
    { type: "text", text: `[cleared tool result: call=7-1, tool=read_file, chars=500, trace=${TRACE}]` },
  ]);
  expect(clearer.l4Chars(step.messages)).toBe(step.totalL4Chars);
});

test("with an overflow store a cleared result is saved once, its placeholder ends with file= and stays byte-identical", () => {
  const root = mkdtempSync(join(tmpdir(), "turn-clear-overflow-"));
  try {
    const clearer = createTurnClearer({ baseMessageCount: 4, tracePath: TRACE, overflow: createOverflowStore({ root }) });
    // "b" already names an overflow file, so it is cleared with no second save.
    const spilled: Message = { ...result("b", 0), content: [{ type: "text", text: `head\n[Output truncated ... saved to ${root}/.overflow/x.txt ...]${"z".repeat(20_000)}` }] };
    const messages = [...base(), result("a", 20_000), spilled, result("c", 5_000), result("d", 5_000), result("e", 5_000)];
    const first = clearer.prepare(messages);
    expect(first.newlyCleared).toBe(2);
    const files = readdirSync(join(root, ".overflow"));
    expect(files).toHaveLength(1);
    const path = join(root, ".overflow", files[0]!);
    expect(readFileSync(path, "utf8")).toBe("x".repeat(20_000));
    expect(textOf(first.messages[4]!)).toBe(`[cleared tool result: call=a, tool=lookup, chars=20000, trace=${TRACE}, file=${path}]`);
    expect(textOf(first.messages[5]!)).toBe(line("b", textOf(spilled).length));
    const second = clearer.prepare([...messages, result("f", 5_000)]);
    expect(second.messages.slice(0, 9)).toEqual(first.messages);
    expect(readdirSync(join(root, ".overflow"))).toHaveLength(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a step that reclaims too little saves no file", () => {
  const root = mkdtempSync(join(tmpdir(), "turn-clear-overflow-"));
  try {
    const clearer = createTurnClearer({ baseMessageCount: 4, tracePath: TRACE, overflow: createOverflowStore({ root }) });
    const step = clearer.prepare([...base(), result("a", 15_000), result("b", 12_000), result("c", 12_000), result("d", 12_000)]);
    expect(step.newlyCleared).toBe(0);
    expect(readdirSync(root)).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
