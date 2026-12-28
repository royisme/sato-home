// Purpose: the host cards' entities (`telegram-card-entities.ts`, k-tg-cards-1) are valid UTF-16 spans
// over the unchanged text: bold heads and states, the task id in `code`, and a long block collapsed
// at its thresholds. Pure, no I/O. Caller: `bun test`.

import { expect, test } from "bun:test";
import type { MessageEntity } from "grammy/types";
import {
  approvalEntities,
  detailEntities,
  questionEntities,
  statusEntities,
  taskCardEntities,
} from "./telegram-card-entities";

/** The text each entity covers, so a test reads what is bold or collapsed, not offsets. */
const spans = (text: string, entities: MessageEntity[]) =>
  entities.map((entity) => [entity.type, text.slice(entity.offset, entity.offset + entity.length)]);

/** Every span inside the text, non-empty, sorted, and either disjoint or nested. */
const valid = (text: string, entities: MessageEntity[]) => {
  for (const [index, entity] of entities.entries()) {
    expect(entity.offset).toBeGreaterThanOrEqual(0);
    expect(entity.length).toBeGreaterThan(0);
    expect(entity.offset + entity.length).toBeLessThanOrEqual(text.length);
    const previous = entities[index - 1];
    if (previous !== undefined) {
      expect(previous.offset < entity.offset || (previous.offset === entity.offset && previous.length >= entity.length)).toBe(true);
      const disjoint = previous.offset + previous.length <= entity.offset;
      const nested = entity.offset + entity.length <= previous.offset + previous.length;
      expect(disjoint || nested).toBe(true);
    }
  }
};

test("a task card bolds the state and the title, and collapses a stage block from three lines or 200 units", () => {
  const short = "▶ running · 3 min\nFix the login test\nreading the tests";
  expect(spans(short, taskCardEntities(short))).toEqual([["bold", "▶ running · 3 min"], ["bold", "Fix the login test"]]);
  const long = "▶ 运行中 · 3 分钟\n修复登录 😀 测试\nstage\nrunning a command\n「npm test」";
  const entities = taskCardEntities(long);
  valid(long, entities);
  expect(spans(long, entities)).toEqual([
    ["bold", "▶ 运行中 · 3 分钟"], ["bold", "修复登录 😀 测试"],
    ["expandable_blockquote", "stage\nrunning a command\n「npm test」"],
  ]);
  const wide = `▶ running · 1 min\ntitle\n${"y".repeat(200)}`;
  expect(spans(wide, taskCardEntities(wide)).at(-1)).toEqual(["expandable_blockquote", "y".repeat(200)]);
  const narrow = `▶ running · 1 min\ntitle\n${"y".repeat(199)}`;
  expect(taskCardEntities(narrow)).toHaveLength(2);
  const finished = "✅ completed · 4 min · $0.12\nFix it";
  expect(taskCardEntities(finished)).toHaveLength(2);
});

test("a detail bolds the state, puts the id in code, bolds the headings and collapses a long section", () => {
  const text = [
    "▶ running · t-4f2a", "Fix the login test", "Project demo · Executor claude", "Started 12:30 · 5 min", "Steps 2",
    "Recent tool calls", "✓ Read: a.ts", "⋯ Bash: npm test",
    "Progress", "12:31 one", "12:32 two", "12:33 three", "12:34 four",
    "Result ok · $0.12", "checks pass", "Files report.md",
  ].join("\n");
  const entities = detailEntities(text);
  valid(text, entities);
  expect(spans(text, entities)).toEqual([
    ["bold", "▶ running"], ["code", "t-4f2a"],
    ["bold", "Recent tool calls"],
    ["bold", "Progress"], ["expandable_blockquote", "12:31 one\n12:32 two\n12:33 three\n12:34 four"],
    ["bold", "Result ok · $0.12"],
  ]);
  // The Chinese headings are read the same way; a 280-unit result body collapses, and the Files line is outside it.
  const zh = ["⚠ 需要处理 · t-1", "标题", "最近工具调用", "✗ edit: x", "结果：失败 · $0.00", "z".repeat(280), "文件 a.md"].join("\n");
  expect(spans(zh, detailEntities(zh))).toEqual([
    ["bold", "⚠ 需要处理"], ["code", "t-1"], ["bold", "最近工具调用"], ["bold", "结果：失败 · $0.00"],
    ["expandable_blockquote", "z".repeat(280)],
  ]);
  expect(detailEntities("")).toEqual([]);
});

test("/status bolds its header and each living task's state line, never a finished one", () => {
  const text = "Status\nTasks: 1 running, 1 waiting\n▶ running · 3 min\nFix it\n⏸ waiting for approval · 1 min\nDeploy\nApprovals: 1 pending -> /approvals";
  const entities = statusEntities(text);
  valid(text, entities);
  expect(spans(text, entities)).toEqual([
    ["bold", "Status"], ["bold", "▶ running · 3 min"], ["bold", "⏸ waiting for approval · 1 min"],
  ]);
  expect(spans("状态\n✅ 完成", statusEntities("状态\n✅ 完成"))).toEqual([["bold", "状态"]]);
});

test("an approval keeps its note in sight: a short prompt is only bold, a long body is collapsed above the note", () => {
  const note = "Answer with the buttons below.";
  const short = `t-1: Allow Bash?\n${note}`;
  expect(spans(short, approvalEntities(short))).toEqual([["bold", "t-1: Allow Bash?"]]);
  const lines = `t-1: Run this?\nline one\nline two\nline three\nline four\n${note}`;
  const entities = approvalEntities(lines);
  valid(lines, entities);
  expect(spans(lines, entities)).toEqual([
    ["bold", "t-1: Run this?"], ["expandable_blockquote", "line one\nline two\nline three\nline four"],
  ]);
  // One long line: only the task prefix is bold, the rest of it is collapsed, the note is untouched.
  const oneLine = `t-1: ${"rm ".repeat(100)}\n${note}`;
  expect(spans(oneLine, approvalEntities(oneLine))).toEqual([
    ["bold", "t-1:"], ["expandable_blockquote", "rm ".repeat(100)],
  ]);
  // 240 units is not yet long; 241 is.
  expect(approvalEntities(`t-1: q\n${"a".repeat(240)}\n${note}`)).toHaveLength(1);
  expect(approvalEntities(`t-1: q\n${"a".repeat(241)}\n${note}`)).toHaveLength(2);
});

test("a question card follows the same shape: bold first line, long body collapsed", () => {
  const text = `t-9: 选哪个？\n一\n二\n三\n四\n请点下方按钮选择。`;
  const entities = questionEntities(text);
  valid(text, entities);
  expect(spans(text, entities)).toEqual([["bold", "t-9: 选哪个？"], ["expandable_blockquote", "一\n二\n三\n四"]]);
  expect(spans("one line", questionEntities("one line"))).toEqual([["bold", "one line"]]);
});
