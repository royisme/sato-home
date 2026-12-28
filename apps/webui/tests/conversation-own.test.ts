// Verifies homeAgent's own conversation layer without a browser (k-webui-own-3): a message's plain text, that message text never becomes HTML or a script link, the composer's mention editing, the kind of a file by its name, and that nothing under `src/conversation/` imports from openbot or its libraries.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToString } from "@solidjs/web";
import { describe, expect, it } from "vitest";
import { attachmentReferenceTone, fileSize } from "../src/conversation/Cards";
import { activeMentionQuery, applyMentionSelection, mentionOptions } from "../src/conversation/ComposerEditor";
import { MarkdownMessageText, markdownPlainText, safeHref } from "../src/conversation/MarkdownMessageText";
import { type AgentProfile, chatTagReferences } from "../src/ui";

const agent = (id: string, name: string): AgentProfile => ({
  id,
  name,
  title: "",
  description: "",
  notifications: false,
  provider: "",
  model: "",
  reasoningEffort: "",
  threadId: null,
  avatarSeed: id,
  avatarHue: null,
  avatarUrl: null,
  updatedAt: "",
  time: "",
  preview: "",
});

const html = (body: string): string => renderToString(() => MarkdownMessageText({ body }));

describe("markdownPlainText", () => {
  it.each([
    ["# Title\n\nHello **bold** and _soft_ ~~gone~~ `code`", "Title Hello bold and soft gone code"],
    ["- one\n- two\n  - three\n\n1. four", "one two three four"],
    ["> quoted\n\n[docs](https://example.com) ![alt](https://example.com/a.png)", "quoted docs alt"],
    ["| a | b |\n|---|---|\n| 1 | 2 |", "a b 1 2"],
    ["```ts\nconst a = 1;\n```\nafter", "const a = 1; after"],
    ["中文**强调。**后面 &lt;tag&gt;", "中文强调。后面 <tag>"],
    ["ask @[小雨](agent:bot:yu) now", "ask @小雨 now"],
  ])("keeps the words of %j", (source, words) => {
    expect(markdownPlainText(source)).toBe(words);
  });
});

describe("message text as HTML", () => {
  it.each([
    "javascript:alert(1)",
    "JavaScript:alert(1)",
    " javascript:alert(1)",
    "java\tscript:alert(1)",
    "&#106;avascript:alert(1)",
    "vbscript:msgbox(1)",
    "data:text/html,<script>alert(1)</script>",
    "file:///tmp/a",
    "//other.example/path",
    "/\\other.example/path",
  ])("refuses the address %j", (href) => {
    expect(safeHref(href)).toBeNull();
  });

  it.each(["https://example.com/?a=1&b=2", "http://example.com", "mailto:someone", "#part", "/chat/file"])(
    "keeps the address %j",
    (href) => {
      expect(safeHref(href)).toBe(href);
    },
  );

  it("renders a refused link as its words alone", () => {
    const shown = html("[run](javascript:alert(1)) [open](data:text/html,x) ![pic](javascript:alert(2))");
    expect(shown).not.toMatch(/<a |<img |javascript:|data:text/);
    expect(shown).toContain("run");
  });

  it("opens an allowed link without handing over the page", () => {
    expect(html("[docs](https://example.com)")).toMatch(
      /<a href="https:\/\/example\.com"[^>]*rel="noopener noreferrer"/,
    );
  });

  it("shows raw tags as text", () => {
    const shown = html('<script>alert(1)</script>\n\nhi <img src=x onerror="alert(1)"> <b>you</b>');
    expect(shown).not.toMatch(/<script|<img|<b>/);
    expect(shown).toContain("&lt;script");
  });

  it("escapes the tags of inline and fenced code", () => {
    expect(html("`<b>`\n\n```html\n<script>alert(1)</script>\n```")).not.toMatch(/<b>|<script/);
  });
});

describe("mentions in the composer", () => {
  it.each([
    ["@", 1, { start: 0, query: "" }],
    ["@fo", 3, { start: 0, query: "fo" }],
    ["hi @fo there", 6, { start: 3, query: "fo" }],
    ["第一行\n@小雨", 7, { start: 4, query: "小雨" }],
    ["@everyone", 4, { start: 0, query: "eve" }],
  ])("finds the query of %j at %i", (value, cursor, query) => {
    expect(activeMentionQuery(value, cursor)).toEqual(query);
  });

  it.each([
    ["", 0],
    ["hello", 5],
    ["name@host", 9],
    ["@fox ", 5],
    ["@fox", 0],
    ["@[Fox](agent:fox)", 17],
  ])("finds none in %j at %i", (value, cursor) => {
    expect(activeMentionQuery(value, cursor)).toBeNull();
  });

  it("puts a tag that reads back as the same agent in place of the query", () => {
    const value = "ask @小 please";
    const query = activeMentionQuery(value, 6);
    if (query === null) throw new Error("no query");
    const next = applyMentionSelection(value, 6, query, { kind: "agent", agent: agent("bot:小雨 (法语)", "小雨") });
    const [tag] = chatTagReferences(next.value);
    expect(tag).toMatchObject({ kind: "agent", id: "bot:小雨 (法语)", name: "小雨", start: 4 });
    expect(next.value.slice(tag?.end)).toBe(" please");
    expect(next.value.slice(next.cursor)).toBe("please");
  });

  it("writes everyone as its plain word", () => {
    expect(applyMentionSelection("@ev", 3, { start: 0, query: "ev" }, { kind: "everyone" })).toEqual({
      value: "@everyone ",
      cursor: 10,
    });
  });

  it("offers the names that hold the query, those that start with it first", () => {
    const agents = [agent("1", "Night Owl"), agent("2", "Owen"), agent("3", "小雨")];
    const names = (query: string, everyone: string | null) =>
      mentionOptions(agents, query, everyone).map((option) =>
        option.kind === "everyone" ? "@everyone" : option.agent.name,
      );
    expect(names("ow", "Everyone")).toEqual(["Owen", "Night Owl"]);
    expect(names("", "所有人")).toEqual(["@everyone", "Night Owl", "Owen", "小雨"]);
    expect(names("所有", "所有人")).toEqual(["@everyone"]);
    expect(names("ever", null)).toEqual([]);
  });
});

describe("files", () => {
  it.each([
    ["photo.PNG", "image"],
    ["scan.heic", "image"],
    ["main.ts", "code"],
    ["page.html", "code"],
    ["课表.pdf", "doc"],
    ["notes.md", "doc"],
    ["old.tar.gz", "archive"],
    ["memo.wav", "audio"],
    ["clip.mov", "video"],
    ["Makefile", "file"],
    ["trailing.", "file"],
  ])("takes %s for a file of kind %s", (name, tone) => {
    expect(attachmentReferenceTone(name)).toBe(tone);
  });

  it.each([
    [0, "0 B"],
    [1023, "1023 B"],
    [4300, "4.2 KB"],
    [5 * 1024 * 1024, "5 MB"],
  ])("writes %i bytes as %s", (bytes, text) => {
    expect(fileSize(bytes)).toBe(text);
  });
});

describe("the layer's imports", () => {
  it("has none from openbot or its libraries", () => {
    const folder = join(import.meta.dirname, "../src/conversation");
    const names = readdirSync(folder).sort();
    expect(names).toEqual([
      "Cards.tsx",
      "ChatMessageRow.tsx",
      "ComposerEditor.tsx",
      "ComposerParts.tsx",
      "MarkdownMessageText.tsx",
      "cards.css",
      "conversation.css",
      "message.css",
    ]);
    const imports = names.flatMap((name) =>
      [...readFileSync(join(folder, name), "utf8").matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map(
        ([, source]) => source,
      ),
    );
    // Proves that the pattern reads both kinds of file.
    expect(imports).toEqual(expect.arrayContaining(["../ui", "./message.css"]));
    expect(
      imports.filter((source) => /openbot|@kobalte\/core|lucide-solid|@norbert[_]bodziony\/bloub/.test(source)),
    ).toEqual([]);
  });
});
