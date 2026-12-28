// Purpose: a Bot API 10.1 rich_message reads as plain text, and a malformed one never throws (k-tg-richtext-1).
import { expect, test } from "bun:test";
import { richMessageText, richText } from "./telegram-rich-text";

test("rich inline text drops its styles and joins its pieces", () => {
  expect(richText("plain")).toBe("plain");
  expect(richText({ type: "bold", text: { type: "concatenation", texts: ["a ", { type: "url", text: "link", url: "https://a.b" }] } })).toBe("a link");
  expect(richText([{ text: "x" }, "y"])).toBe("xy");
});

test("paragraphs, headings, pre, footer, math and quotes are one blank line apart", () => {
  expect(richMessageText({
    blocks: [
      { type: "heading", text: "Title" },
      { type: "paragraph", text: [{ type: "italic", text: "first" }, " line"] },
      { type: "pre", text: "const x = 1;", language: "ts" },
      { type: "mathematical_expression", expression: "e = mc^2" },
      { type: "blockquote", text: "quoted" },
      { type: "pullquote", text: "pulled", credit: "someone" },
      { type: "expandable_blockquote", blocks: [{ type: "paragraph", text: "long" }] },
      { type: "footer", text: "end" },
    ],
  })).toBe("Title\n\nfirst line\n\nconst x = 1;\n\ne = mc^2\n\nquoted\n\npulled\nsomeone\n\nlong\n\nend");
});

test("lists keep their checkboxes and labels; tables, details and media keep their words", () => {
  expect(richMessageText({
    blocks: [
      { type: "list", items: [{ text: "todo", is_checked: false }, { text: "done", is_checked: true }, { label: "1.", text: "first" }, { text: "dot" }] },
      { type: "table", caption: "Prices", cells: [[{ text: "item" }, { text: "cost" }], [{ text: "milk" }, { text: "2" }]] },
      { type: "details", header: "More", blocks: [{ type: "paragraph", text: "hidden" }] },
      { type: "photo", caption: { text: "a cat", credit: "me" } },
      { type: "slideshow", blocks: [{ type: "photo", caption: "one" }], caption: "trip" },
    ],
  })).toBe("☐ todo\n☑ done\n1. first\n• dot\n\nPrices\nitem | cost\nmilk | 2\n\nMore\nhidden\n\na cat\nme\n\none\ntrip");
});

test("an unknown block falls back to its text; an empty or malformed message is undefined", () => {
  expect(richMessageText({ blocks: [{ type: "future_block", text: "kept" }, 7, null, "bare"] })).toBe("kept\n\nbare");
  expect(richMessageText({ text: "  only text  " })).toBe("only text");
  for (const value of [undefined, null, 3, "x", [], {}, { blocks: [] }, { blocks: [{ type: "paragraph", text: "  " }] }, { blocks: "nope" }]) {
    expect(richMessageText(value)).toBeUndefined();
  }
});
