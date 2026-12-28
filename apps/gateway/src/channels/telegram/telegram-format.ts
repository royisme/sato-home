// Telegram Markdown delivery (k-tgrich-1): telegram.ts and the telegram_send_message tool call this
// pure token walker, never an HTML renderer. Tests replace no I/O; UTF-16 spans survive trimming and
// the API's chunk cuts. Phone-sized output (k-tg-richtext-1): a narrow table is one aligned `pre`, a
// wide one becomes one card per row, a long quote is collapsed, and `||text||` is a spoiler.
import type { MessageEntity } from "grammy/types";
import { marked, type MarkedToken, type Token, type Tokens } from "marked";
import { chunkSpans, TELEGRAM_TEXT_LIMIT } from "./telegram-api";

export type FormattedText = { text: string; entities: MessageEntity[] };

/** A table this narrow (columns, and display columns per row) still reads as a grid on a phone. */
const GRID_MAX_COLUMNS = 3;
const GRID_MAX_WIDTH = 44;
/** A quote with this many lines or UTF-16 units is sent collapsed (`expandable_blockquote`). */
const QUOTE_EXPAND_LINES = 4;
const QUOTE_EXPAND_UNITS = 280;
/** The rule a Markdown `---` becomes. */
const RULE = "────────";
/** `||secret||` in plain text; it must not match an empty or a pipe-holding inner text. */
const SPOILER = /\|\|([^|]+?)\|\|/g;
/** Characters a monospace phone font draws two columns wide (CJK, Hangul, full-width forms); not Latin or digits. */
const WIDE = /[\u{1100}-\u{115F}\u{2E80}-\u{A4CF}\u{AC00}-\u{D7A3}\u{F900}-\u{FAFF}\u{FE30}-\u{FE4F}\u{FF00}-\u{FF60}\u{FFE0}-\u{FFE6}]/u;

/** Display columns of a cell: a wide character or one outside the BMP (an emoji) takes two. */
const columns = (text: string): number => [...text].reduce((sum, char) => sum + (WIDE.test(char) || char.length > 1 ? 2 : 1), 0);

/** Inline tokens as plain text, for a table cell: styles dropped, escapes and code kept literal. */
const plain = (tokens: Token[]): string =>
  tokens.map((value) => {
    const token = value as MarkedToken;
    if (token.type === "br") return " ";
    if (token.type === "escape" || token.type === "codespan") return token.text;
    return "tokens" in token && token.tokens !== undefined ? plain(token.tokens) : token.raw;
  }).join("").trim();

/** Adjacent inline text tokens joined: marked splits text at `_`, `*` or a URL, which would split a spoiler. */
const mergeText = (tokens: Token[]): Token[] =>
  tokens.reduce<Token[]>((all, token) => {
    const last = all.at(-1);
    if (token.type === "text" && last?.type === "text" && last.tokens === undefined && token.tokens === undefined) {
      all[all.length - 1] = { ...last, raw: last.raw + token.raw, text: last.text + token.text } as Token;
    } else all.push(token);
    return all;
  }, []);

/** Clip spans before moving their offsets, also used when trimming the rendered text. */
function sliceFormatted(formatted: FormattedText, start: number, end: number): FormattedText {
  return {
    text: formatted.text.slice(start, end),
    entities: formatted.entities.flatMap((entity) => {
      const from = Math.max(start, entity.offset);
      const to = Math.min(end, entity.offset + entity.length);
      return to > from ? [{ ...entity, offset: from - start, length: to - from }] : [];
    }),
  };
}

export function formatMarkdown(markdown: string): FormattedText {
  const formatted: FormattedText = { text: "", entities: [] };
  const append = (text: string) => { formatted.text += text; };
  const span = (entity: MessageEntity, render: () => void) => {
    const offset = formatted.text.length;
    render();
    const length = formatted.text.length - offset;
    if (length > 0) formatted.entities.push({ ...entity, offset, length });
  };
  /** Plain text with each `||secret||` as a spoiler span; whitespace-only inner text stays literal. */
  const spoilers = (text: string): void => {
    let at = 0;
    for (const found of text.matchAll(SPOILER)) {
      if (found[1]!.trim() === "") continue;
      append(text.slice(at, found.index));
      span({ type: "spoiler", offset: 0, length: 0 }, () => append(found[1]!));
      at = found.index + found[0].length;
    }
    append(text.slice(at));
  };
  const inline = (tokens: Token[]): void => {
    for (const value of mergeText(tokens)) {
      // Only marked's built-in lexer is used, with no custom token extensions.
      const token = value as MarkedToken;
      switch (token.type) {
        case "strong":
        case "em":
        case "del":
          span({ type: token.type === "strong" ? "bold" : token.type === "em" ? "italic" : "strikethrough", offset: 0, length: 0 }, () => inline(token.tokens));
          break;
        case "codespan":
          span({ type: "code", offset: 0, length: 0 }, () => append(token.text));
          break;
        case "br": append("\n"); break;
        case "escape": append(token.text); break;
        case "text": spoilers(token.raw); break;
        case "link":
          if (!token.autolink && (token.href.startsWith("http://") || token.href.startsWith("https://"))) {
            span({ type: "text_link", url: token.href, offset: 0, length: 0 }, () => inline(token.tokens));
          } else inline(token.tokens);
          break;
        default: append(token.raw);
      }
    }
  };
  const list = (token: Tokens.List, depth: number): void => {
    token.items.forEach((item, index) => {
      if (index > 0) append("\n");
      const marker = item.task ? (item.checked === true ? "☑ " : "☐ ") : token.ordered ? `${Number(token.start) + index}. ` : "• ";
      append("  ".repeat(depth) + marker);
      // A task item's checkbox is the marker above, not a child.
      item.tokens.filter((child) => child.type !== "space" && child.type !== "checkbox").forEach((child, at) => {
        if (at > 0) append("\n");
        block(child, depth + 1);
      });
    });
  };
  const block = (value: Token, depth: number): void => {
    const token = value as MarkedToken;
    switch (token.type) {
      case "heading":
        span({ type: "bold", offset: 0, length: 0 }, () => inline(token.tokens));
        break;
      case "paragraph": inline(token.tokens); break;
      case "text":
        if (token.tokens !== undefined) inline(token.tokens);
        else append(token.raw);
        break;
      case "list": list(token, depth); break;
      case "code":
        span({ type: "pre", offset: 0, length: 0, ...(token.lang ? { language: token.lang } : {}) }, () => append(token.text));
        break;
      case "blockquote": {
        const offset = formatted.text.length;
        blocks(token.tokens, depth);
        const quoted = formatted.text.slice(offset);
        const long = quoted.split("\n").length >= QUOTE_EXPAND_LINES || quoted.length >= QUOTE_EXPAND_UNITS;
        if (quoted.length > 0) formatted.entities.push({ type: long ? "expandable_blockquote" : "blockquote", offset, length: quoted.length });
        break;
      }
      case "hr": append(RULE); break;
      case "table": table(token); break;
      default: append(token.raw);
    }
  };
  /** A narrow table as an aligned grid in one `pre`; a wide one as one card per row, titled by its first cell. */
  const table = (token: Tokens.Table): void => {
    const header = token.header.map((cell) => plain(cell.tokens));
    const rows = token.rows.map((row) => row.map((cell) => plain(cell.tokens)));
    const widths = header.map((title, index) => Math.max(columns(title), ...rows.map((row) => columns(row[index] ?? ""))));
    const pad = (cell: string, index: number) => cell + " ".repeat(widths[index]! - columns(cell));
    const line = (cells: string[]) => header.map((_, index) => pad(cells[index] ?? "", index)).join(" | ").trimEnd();
    const grid = [line(header), widths.map((width) => "-".repeat(width)).join("-+-"), ...rows.map(line)];
    if (header.length <= GRID_MAX_COLUMNS && grid.every((row) => columns(row) <= GRID_MAX_WIDTH)) {
      span({ type: "pre", offset: 0, length: 0 }, () => append(grid.join("\n")));
      return;
    }
    rows.forEach((row, index) => {
      if (index > 0) append("\n\n");
      span({ type: "bold", offset: 0, length: 0 }, () => append(row[0] || `#${index + 1}`));
      header.slice(1).forEach((title, at) => {
        const value = row[at + 1] ?? "";
        if (value !== "") append(`\n${title === "" ? "" : `${title}: `}${value}`);
      });
    });
  };
  const blocks = (tokens: Token[], depth: number): void => {
    tokens.filter((token) => token.type !== "space").forEach((token, index) => {
      if (index > 0) append("\n\n");
      block(token, depth);
    });
  };
  blocks(marked.lexer(markdown, { gfm: true }), 0);
  formatted.entities.sort((a, b) => a.offset - b.offset || b.length - a.length);
  const start = formatted.text.length - formatted.text.trimStart().length;
  return sliceFormatted(formatted, start, formatted.text.trimEnd().length);
}

export function chunkFormatted(formatted: FormattedText, limit = TELEGRAM_TEXT_LIMIT): FormattedText[] {
  return chunkSpans(formatted.text, limit).map(({ start, end }) => sliceFormatted(formatted, start, end));
}
