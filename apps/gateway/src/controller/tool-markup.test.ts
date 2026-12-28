// A tool call written as text is cut at its first marker, also when the marker is split across deltas, and text that only looks like a marker's start passes whole.
import { expect, test } from "bun:test";
import { markupCut } from "./tool-markup";

test("the cut keeps the words before the first marker, across split deltas, and counts the rest as dropped", () => {
  const parts = ["好，我调到六十五。]<]mini", "max[>[<tool_call>\n{}", "</tool_call>再见"];
  const markup = markupCut();
  const said = parts.map((part) => markup.push(part)).join("") + markup.end();
  expect(said).toBe("好，我调到六十五。");
  expect(markup.dropped()).toBe(parts.join("").length - "好，我调到六十五。".length);
});

test("text that only looks like a marker's start passes whole", () => {
  const markup = markupCut();
  const said = markup.push("a <to") + markup.push("ols b") + markup.end();
  expect(said).toBe("a <tools b");
  expect(markup.dropped()).toBe(0);
});

test("a held marker start is released by end", () => {
  const markup = markupCut();
  expect(markup.push("x <")).toBe("x ");
  expect(markup.end()).toBe("<");
});
