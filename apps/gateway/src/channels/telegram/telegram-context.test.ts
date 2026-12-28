// Purpose: /context shows the newest turn's use against the window, the provider's cache counts, every prompt part in join order with its mark and a divider after the unchanged ones, and the history window, in one language, and says "unknown" instead of guessing (k-ctxview-1).
import { expect, test } from "bun:test";
import type { MarkedPart, PartMark } from "../../controller/prompt-parts";
import type { ContextUse } from "../../controller/turn";
import type { Telegram } from "./telegram";
import { createTelegramCommands, hhmm } from "./telegram-commands";
import { contextText, type ContextHistory } from "./telegram-context";

const part = (group: MarkedPart["group"], name: string, chars: number, mark: PartMark, lines?: number): MarkedPart =>
  ({ group, name, chars, hash: name, mark, ...(lines === undefined ? {} : { lines }) });

/** Nine parts of 1000 characters in all: three same, then changed, same, the history appended, and three changed. */
const NINE: MarkedPart[] = [
  part("system", "prefix", 300, "same"),
  part("system", "tree", 100, "same"),
  part("system", "SOUL", 200, "same"),
  part("system", "MEMORY", 100, "changed"),
  part("tools", "tools", 100, "same"),
  part("history", "history", 100, "added", 41),
  part("facts", "now", 30, "changed"),
  part("facts", "tasks", 20, "changed"),
  part("facts", "trigger", 50, "changed"),
];

const USE: ContextUse = {
  at: 0, model: "p/m", window: 1_000_000, first: 1000, used: 1200,
  cache: { read: 800, write: 100, uncached: 100 }, parts: NINE, history: [],
};
const HISTORY: ContextHistory = { lines: 41, chars: 11_820, budget: 12_000, through: 5321, pending: 53 };

test("the answer in English: header, use, cache, the parts in order with the divider before the first change, rounds, history window and prompt hint", () => {
  expect(contextText({ name: undefined, use: USE, time: "14:32", history: HISTORY }, "en")).toBe([
    "Context · main (last turn 14:32, p/m)",
    "Used 1.2K / 1M tokens, 0.1%",
    "First-round prompt cache, as the provider reported: read 800 · write 100 · uncached 100",
    "Joined in this order (tokens split by characters; marks compare with this conversation's previous turn):",
    "1. host prefix 300 · same",
    "2. home facts 100 · same",
    "3. persona SOUL 200 · same",
    "—— above: the same as the previous turn ——",
    "4. persona MEMORY 100 · changed",
    "5. tool declarations 100 · same",
    "6. history, 41 lines 100 · appended",
    "7. time 30 · changed",
    "8. tasks line 20 · changed",
    "9. this message 50 · changed",
    "Reply and tool rounds 200",
    "History window: 41 lines, 11,820 / 12,000 characters; summary kept; outside the window and not summarised: 12 lines",
    "Full prompt: /context prompt",
  ].join("\n"));
});

test("the answer in Chinese holds the same numbers and parts", () => {
  expect(contextText({ name: undefined, use: USE, time: "14:32", history: HISTORY }, "zh")).toBe([
    "上下文 · 主对话（上一轮 14:32，p/m）",
    "已用 1.2K / 1M 词元，0.1%",
    "首轮提示的缓存（提供方报告）：读 800 · 写 100 · 未缓存 100",
    "拼接顺序（词元按字符比例估算；标记与本对话上一轮比较）：",
    "1. 主机前缀 300 · 不变",
    "2. 目录事实 100 · 不变",
    "3. 人格 SOUL 200 · 不变",
    "—— 以上与上一轮相同 ——",
    "4. 人格 MEMORY 100 · 变了",
    "5. 工具说明 100 · 不变",
    "6. 历史 41 行 100 · 末尾追加",
    "7. 时间 30 · 变了",
    "8. 任务行 20 · 变了",
    "9. 这条消息 50 · 变了",
    "回复与工具往返 200",
    "历史窗口：41 行，11,820 / 12,000 字符；有摘要；窗口外未摘要 12 行",
    "完整提示词：/context prompt",
  ].join("\n"));
});

test("a first reading has no divider, because no part is the same as a turn before", () => {
  const first = NINE.map((entry): MarkedPart => ({ ...entry, mark: "first" }));
  const answer = contextText({ name: undefined, use: { ...USE, parts: first }, time: "14:32", history: HISTORY }, "en");
  expect(answer).not.toContain("above: the same");
  expect(answer).toContain("1. host prefix 300 · first reading");
});

test("a provider that gave no split of its count (first 0) shows ? for every part", () => {
  const use: ContextUse = { ...USE, first: 0, used: 1200, cache: { read: 0, write: 0, uncached: 0 } };
  const lines = contextText({ name: undefined, use, time: "14:32", history: HISTORY }, "en").split("\n");
  expect(lines[4]).toBe("1. host prefix ? · same");
  expect(lines[13]).toBe("9. this message ? · changed");
  // The rounds are unknown too when no first round is known.
  expect(lines[14]).toBe("Reply and tool rounds ?");
});

test("a model with no window gives no percent", () => {
  const lines = contextText({ name: undefined, use: { ...USE, window: undefined }, time: "14:32", history: HISTORY }, "en").split("\n");
  expect(lines[1]).toBe("Used 1.2K tokens; the window is unknown, so no percent");
});

test("a thread with no reading since the gateway started says the tokens and parts are unknown and keeps its name", () => {
  const history: ContextHistory = { lines: 0, chars: 0, budget: 12_000, through: undefined, pending: 0 };
  expect(contextText({ name: "法语", use: undefined, time: undefined, history }, "en")).toBe([
    "Context · 法语",
    "No reply in this conversation since the gateway started; its tokens and parts are unknown.",
    "History window: 0 lines, 0 / 12,000 characters; no summary; outside the window and not summarised: 0 lines",
    "Full prompt: /context prompt",
  ].join("\n"));
});

test("a thread's reading names the thread in the header", () => {
  const header = contextText({ name: "法语", use: USE, time: "14:32", history: HISTORY }, "en").split("\n")[0];
  expect(header).toBe("Context · 法语 (last turn 14:32, p/m)");
});

test("/context in a thread's conversation asks for that conversation and sends its answer", async () => {
  const sent: string[] = [];
  const telegram: Telegram = {
    send: async (text) => { sent.push(text); return { ok: true, messageIds: [1] }; },
    sendFile: async () => ({ ok: true, messageIds: [2] }),
  };
  const asked: string[] = [];
  // The thread's key, and its name from the thread index (k-spaceid-1).
  const commands = createTelegramCommands({ nameOf: (conv) => (conv === "thread:id:1" ? "法语" : undefined),
    telegram, controller: { requests: async () => [] }, history: async () => ({ day: "2026-11-15", timeZone: "UTC", tasks: [], approvals: [] }),
    pageVisible: () => false, quietUntil: () => undefined,
    stopReply: async () => false, now: () => 0, timeZone: "UTC", language: () => "en",
    context: async (conv) => { asked.push(conv); return { use: USE, history: HISTORY }; },
  });
  await commands.run("context", 7, undefined, { conv: "thread:id:1" });
  expect(asked).toEqual(["thread:id:1"]);
  expect(sent).toEqual([contextText({ name: "法语", use: USE, time: hhmm(0, "UTC"), history: HISTORY }, "en")]);
});
