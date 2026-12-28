// Purpose: Markdown in, Telegram text and entities out; chunks keep each span formatted, with no I/O.
import { expect, test } from "bun:test";
import { chunkText } from "./telegram-api";
import { chunkFormatted, formatMarkdown } from "./telegram-format";

test("ordinary text and escaped punctuation stay literal with no entities", () => {
  for (const text of ["snake_case_name", "a < b & c", "中文 123 file_name.ts https://a.b"]) {
    expect(formatMarkdown(text)).toEqual({ text, entities: [] });
  }
  expect(formatMarkdown("\\*x\\*")).toEqual({ text: "*x*", entities: [] });
});

test("inline styles use UTF-16 offsets", () => {
  expect(formatMarkdown("**粗体** *斜体* `x`")).toEqual({
    text: "粗体 斜体 x",
    entities: [
      { type: "bold", offset: 0, length: 2 },
      { type: "italic", offset: 3, length: 2 },
      { type: "code", offset: 6, length: 1 },
    ],
  });
  expect(formatMarkdown("😀 **b**")).toEqual({ text: "😀 b", entities: [{ type: "bold", offset: 3, length: 1 }] });
  expect(formatMarkdown("~~gone~~")).toEqual({ text: "gone", entities: [{ type: "strikethrough", offset: 0, length: 4 }] });
});

test("headings and blocks get entities and one blank line between blocks", () => {
  expect(formatMarkdown("## 标题\n\nfirst\nsecond  \nthird")).toEqual({
    text: "标题\n\nfirst\nsecond\nthird",
    entities: [{ type: "bold", offset: 0, length: 2 }],
  });
  expect(formatMarkdown("> **quote**\n>\n> tail")).toEqual({
    text: "quote\n\ntail",
    entities: [{ type: "blockquote", offset: 0, length: 11 }, { type: "bold", offset: 0, length: 5 }],
  });
});

test("lists preserve their numbering, inline formatting and nested indentation", () => {
  expect(formatMarkdown("- a\n- **b**")).toEqual({ text: "• a\n• b", entities: [{ type: "bold", offset: 6, length: 1 }] });
  expect(formatMarkdown("1. x\n2. y")).toEqual({ text: "1. x\n2. y", entities: [] });
  expect(formatMarkdown("3. x\n4. y")).toEqual({ text: "3. x\n4. y", entities: [] });
  expect(formatMarkdown("- a\n  - **b**\n    - c\n- d")).toEqual({
    text: "• a\n  • b\n    • c\n• d",
    entities: [{ type: "bold", offset: 8, length: 1 }],
  });
});

test("code is literal, never HTML-escaped, and a narrow table is an aligned grid", () => {
  const text = '1 < 2 && "a"';
  expect(formatMarkdown('```ts\n' + text + '\n```')).toEqual({ text, entities: [{ type: "pre", offset: 0, length: text.length, language: "ts" }] });
  const grid = "a | b\n--+--\nx | y";
  expect(formatMarkdown("| a | b |\n| - | - |\n| x | y |")).toEqual({ text: grid, entities: [{ type: "pre", offset: 0, length: grid.length }] });
  expect(formatMarkdown("<b>literal</b>")).toEqual({ text: "<b>literal</b>", entities: [] });
});

test("only explicit HTTP links get a text_link entity", () => {
  expect(formatMarkdown("[文档](https://a.b/c_d)")).toEqual({
    text: "文档", entities: [{ type: "text_link", offset: 0, length: 2, url: "https://a.b/c_d" }],
  });
  for (const markdown of ["https://a.b", "<https://a.b>", "[https://a.b](mailto:a.b)"]) {
    expect(formatMarkdown(markdown)).toEqual({ text: "https://a.b", entities: [] });
  }
});

test("trim moves and clips spans, dropping empty ones", () => {
  expect(formatMarkdown("  😀 **b**  \n\n")).toEqual({ text: "😀 b", entities: [{ type: "bold", offset: 3, length: 1 }] });
  expect(formatMarkdown("```\n  x  \n```")).toEqual({ text: "x", entities: [{ type: "pre", offset: 0, length: 1 }] });
  expect(formatMarkdown("```\n \n```")).toEqual({ text: "", entities: [] });
});

test("a span across a cut remains formatted inside both chunks", () => {
  for (const text of ["abcdefghijklmnop", "abcdef\nghijklmnop"]) {
    const chunks = chunkFormatted({ text, entities: [{ type: "bold", offset: 2, length: text.length - 2 }] }, 10);
    expect(chunks.map((chunk) => chunk.text)).toEqual(chunkText(text, 10));
    expect(chunks).toHaveLength(2);
    chunks.forEach((chunk) => {
      expect(chunk.entities).toHaveLength(1);
      const entity = chunk.entities[0]!;
      expect(entity.type).toBe("bold");
      expect(entity.offset).toBeGreaterThanOrEqual(0);
      expect(entity.length).toBeGreaterThan(0);
      expect(entity.offset + entity.length).toBeLessThanOrEqual(chunk.text.length);
    });
    expect(chunks[0]!.entities[0]!.offset).toBe(2);
    expect(chunks[1]!.entities).toEqual([{ type: "bold", offset: 0, length: chunks[1]!.text.length }]);
  }
  expect(chunkFormatted({ text: "abc\ndefghijk", entities: [{ type: "bold", offset: 3, length: 1 }] }, 10).every((chunk) => chunk.entities.length === 0)).toBe(true);
});

test("a narrow table aligns its cells by display width, with no pipes of Markdown left", () => {
  const formatted = formatMarkdown("| 名字 | 值 |\n|---|---|\n| \\*\\*x\\*\\* | \\|y |");
  expect(formatted.text).toBe("名字  | 值\n------+---\n**x** | |y");
  expect(formatted.entities).toEqual([{ type: "pre", offset: 0, length: formatted.text.length }]);
  expect(formatted.text).not.toContain("|---");
});

test("a wide table becomes one card per row with a bold title and header lines", () => {
  const formatted = formatMarkdown("| Name | Age | City | Note |\n|---|---|---|---|\n| Ann | 30 | Paris | **ok** |\n|  | 4 |  | x |");
  expect(formatted.text).toBe("Ann\nAge: 30\nCity: Paris\nNote: ok\n\n#2\nAge: 4\nNote: x");
  expect(formatted.entities).toEqual([
    { type: "bold", offset: 0, length: 3 },
    { type: "bold", offset: 34, length: 2 },
  ]);
  // Three columns, but one row wider than a phone: cards too.
  const long = "y".repeat(50);
  expect(formatMarkdown(`| a | b |\n|---|---|\n| x | ${long} |`).text).toBe(`x\nb: ${long}`);
});

test("a short quote stays a blockquote; four lines or 280 units collapse it", () => {
  expect(formatMarkdown("> one\n> two\n> three").entities).toEqual([{ type: "blockquote", offset: 0, length: 13 }]);
  expect(formatMarkdown("> 1\n>\n> 2").entities).toEqual([{ type: "blockquote", offset: 0, length: 4 }]);
  expect(formatMarkdown("> a  \n> b  \n> c  \n> d").entities).toEqual([{ type: "expandable_blockquote", offset: 0, length: 7 }]);
  const long = "x".repeat(280);
  expect(formatMarkdown(`> ${long}`).entities).toEqual([{ type: "expandable_blockquote", offset: 0, length: 280 }]);
  expect(formatMarkdown(`> ${long.slice(1)}`).entities).toEqual([{ type: "blockquote", offset: 0, length: 279 }]);
});

test("task items get checkboxes and a rule replaces ---", () => {
  expect(formatMarkdown("- [ ] buy\n- [x] **done**\n- plain")).toEqual({
    text: "☐ buy\n☑ done\n• plain",
    entities: [{ type: "bold", offset: 8, length: 4 }],
  });
  expect(formatMarkdown("above\n\n---\n\nbelow")).toEqual({ text: "above\n\n────────\n\nbelow", entities: [] });
});

test("||text|| is a spoiler in text, never in code, and an empty one stays literal", () => {
  expect(formatMarkdown("the answer is ||forty_two|| ok")).toEqual({
    text: "the answer is forty_two ok",
    entities: [{ type: "spoiler", offset: 14, length: 9 }],
  });
  expect(formatMarkdown("`||x||` and ||  || and a || b")).toEqual({
    text: "||x|| and ||  || and a || b",
    entities: [{ type: "code", offset: 0, length: 5 }],
  });
  expect(formatMarkdown("```\n||x||\n```")).toEqual({ text: "||x||", entities: [{ type: "pre", offset: 0, length: 5 }] });
  // Ordinary text with single pipes comes back unchanged.
  expect(formatMarkdown("a | b, c|d 中文 123")).toEqual({ text: "a | b, c|d 中文 123", entities: [] });
});

test("a hard cut never splits a surrogate pair, and a span stays valid in both chunks", () => {
  const text = "abcdefghi😀xyz";
  expect(chunkText(text, 10)).toEqual(["abcdefghi", "😀xyz"]);
  const chunks = chunkFormatted({ text, entities: [{ type: "bold", offset: 9, length: 2 }] }, 10);
  expect(chunks).toEqual([
    { text: "abcdefghi", entities: [] },
    { text: "😀xyz", entities: [{ type: "bold", offset: 0, length: 2 }] },
  ]);
  // A pre with its language keeps it on both sides of a cut.
  const pre = chunkFormatted({ text: "x".repeat(15), entities: [{ type: "pre", offset: 0, length: 15, language: "ts" }] }, 10);
  expect(pre.map((chunk) => chunk.entities)).toEqual([
    [{ type: "pre", offset: 0, length: 10, language: "ts" }],
    [{ type: "pre", offset: 0, length: 5, language: "ts" }],
  ]);
});
