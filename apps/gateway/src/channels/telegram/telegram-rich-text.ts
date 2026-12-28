// Inbound rich messages (Bot API 10.1 `rich_message`, k-tg-richtext-1): a forwarded article or a
// formatted post carries its words in `rich_message.blocks`, not in `text` or `caption`, so the poll
// reads them through `richMessageText` and the owner's message never reaches the turn empty. Pure, no
// I/O; an unknown block or a malformed payload is read for whatever text it holds, never thrown on
// (D11). Callers: `channels/telegram/telegram-poll.ts` and the tests.

type Fields = Record<string, unknown>;

const fieldsOf = (value: unknown): Fields | undefined =>
  // boundary: a wire payload, read field by field below
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Fields) : undefined;

const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/**
 * Rich inline text as plain text: a string, a list of pieces, a styled piece (`{ type, text }`, its
 * style dropped) or a concatenation (`{ texts }`).
 */
export function richText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(richText).join("");
  const fields = fieldsOf(value);
  if (fields === undefined) return "";
  if (fields.text !== undefined) return richText(fields.text);
  if (fields.texts !== undefined) return richText(fields.texts);
  return typeof fields.expression === "string" ? fields.expression : "";
}

/** The lines of non-empty texts, in order. */
const lines = (...texts: string[]): string => texts.map((text) => text.trim()).filter(Boolean).join("\n");

/** A media block's caption: rich text, or `{ text, credit }`. */
const captionOf = (value: unknown): string => {
  const fields = fieldsOf(value);
  return fields !== undefined && fields.credit !== undefined ? lines(richText(fields.text), richText(fields.credit)) : richText(value);
};

/** One list item: its checkbox or label, then its text or its own blocks. */
const itemText = (value: unknown): string => {
  const item = fieldsOf(value) ?? {};
  const checked = item.is_checked ?? item.checked;
  const marker = typeof checked === "boolean" ? (checked ? "☑ " : "☐ ") : typeof item.label === "string" ? `${item.label} ` : "• ";
  const body = item.blocks !== undefined ? blocksText(item.blocks, "\n") : richText(item.text);
  return body.trim() === "" ? "" : marker + body.trim();
};

/** One block as plain text; an unknown type falls back to its `text`, its blocks and its caption. */
function blockText(value: unknown): string {
  const block = fieldsOf(value);
  if (block === undefined) return typeof value === "string" ? value : "";
  switch (block.type) {
    case "list":
      return lines(...listOf(block.items).map(itemText));
    case "table":
      return lines(richText(block.caption ?? block.title), ...listOf(block.cells ?? block.rows).map((row) =>
        listOf(row).map((cell) => richText(cell).trim()).join(" | ")));
    case "details":
      return lines(richText(block.header ?? block.summary), blocksText(block.blocks, "\n"));
    case "pullquote":
    case "blockquote":
    case "expandable_blockquote":
      return lines(richText(block.text), blocksText(block.blocks, "\n"), richText(block.credit));
    default:
      return lines(richText(block.text ?? block.expression), blocksText(block.blocks ?? block.items, "\n"), captionOf(block.caption));
  }
}

/** Blocks joined by `separator`, empty ones left out. */
const blocksText = (value: unknown, separator: string): string =>
  listOf(value).map(blockText).map((text) => text.trim()).filter(Boolean).join(separator);

/** The whole rich message as plain text: its blocks, one blank line apart; undefined when it holds no words. */
export function richMessageText(richMessage: unknown): string | undefined {
  const fields = fieldsOf(richMessage);
  if (fields === undefined) return undefined;
  const text = (fields.blocks !== undefined ? blocksText(fields.blocks, "\n\n") : richText(fields.text)).trim();
  return text === "" ? undefined : text;
}
