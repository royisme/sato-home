// Telegram entities for the host's own cards (k-tg-cards-1): bold headers and states, a task id in
// `code`, and a long block collapsed as an `expandable_blockquote`, computed from a card's
// already formatted text. Pure and zero I/O: the text is never changed, so the plain text a 400
// falls back to is the same text. Offsets are UTF-16 units (JS string indices), as the Bot API
// counts them. Callers: `telegram-cards.ts`, `telegram-task-buttons.ts`, `telegram-commands.ts`,
// `telegram-command-buttons.ts`, `telegram-escalate.ts` and `telegram-questions.ts`.

import type { MessageEntity } from "grammy/types";
import { CARD_UI_LINES } from "./telegram-card-lines";
import { DETAIL_LINES } from "./telegram-lines";

/** A card's stage block this long (lines or UTF-16 units) is collapsed. */
const CARD_BLOCK_LINES = 3;
const CARD_BLOCK_UNITS = 200;
/** A detail section's body this long is collapsed (the same numbers as a long Markdown quote). */
const DETAIL_BLOCK_LINES = 4;
const DETAIL_BLOCK_UNITS = 280;
/** An approval or question body longer than this many units, or of this many lines, is collapsed. */
const PROMPT_BLOCK_UNITS = 240;
const PROMPT_BLOCK_LINES = 4;
/** The state icons a living task's line starts with in `/status` (`CARD_LINES`); never a finished one's. */
const LIVE_STATE = /^(▶|⏸|⏳|🔄|⚠)/u;

type Line = { start: number; end: number; text: string };

/** Each line with its start and end offset; the end excludes the newline. */
const linesOf = (text: string): Line[] => {
  let start = 0;
  return text.split("\n").map((line) => {
    const entry = { start, end: start + line.length, text: line };
    start += line.length + 1;
    return entry;
  });
};

const entity = (type: "bold" | "code" | "expandable_blockquote", offset: number, end: number): MessageEntity[] =>
  end > offset ? [{ type, offset, length: end - offset }] : [];

/** Lines `from`..`to` (inclusive) as one collapsed block when they are long enough. */
const block = (lines: Line[], from: number, to: number, minLines: number, minUnits: number): MessageEntity[] => {
  if (from > to || from >= lines.length) return [];
  const start = lines[from]!.start;
  const end = lines[Math.min(to, lines.length - 1)]!.end;
  return to - from + 1 >= minLines || end - start >= minUnits ? entity("expandable_blockquote", start, end) : [];
};

const sorted = (entities: MessageEntity[]): MessageEntity[] =>
  entities.sort((left, right) => left.offset - right.offset || right.length - left.length);

/** A task card: the state line and the title bold, a long stage block collapsed. */
export function taskCardEntities(text: string): MessageEntity[] {
  const lines = linesOf(text);
  return sorted([
    ...lines.slice(0, 2).flatMap((line) => entity("bold", line.start, line.end)),
    ...block(lines, 2, lines.length - 1, CARD_BLOCK_LINES, CARD_BLOCK_UNITS),
  ]);
}

/** A task detail: the state bold and the id in `code` on line 0, the section headings bold, a long section body collapsed. */
export function detailEntities(text: string): MessageEntity[] {
  const lines = linesOf(text);
  if (lines.length === 0 || text === "") return [];
  const labels = [DETAIL_LINES.zh, DETAIL_LINES.en];
  const tools = [CARD_UI_LINES.zh.toolsHeading, CARD_UI_LINES.en.toolsHeading];
  const isHeading = (line: string): boolean =>
    labels.some((label) => line === label.progress || line.startsWith(label.resultOk) || line.startsWith(label.resultFailed))
    || tools.includes(line);
  const isFiles = (line: string): boolean => labels.some((label) => line.startsWith(`${label.files} `));
  const first = lines[0]!;
  const cut = first.text.lastIndexOf(" · ");
  const head = cut === -1
    ? entity("bold", first.start, first.end)
    : [...entity("bold", first.start, first.start + cut), ...entity("code", first.start + cut + 3, first.end)];
  const sections = lines.flatMap((line, index) => {
    if (index === 0 || !isHeading(line.text)) return [];
    let last = index;
    while (last + 1 < lines.length && !isHeading(lines[last + 1]!.text) && !isFiles(lines[last + 1]!.text)) last += 1;
    return [...entity("bold", line.start, line.end), ...block(lines, index + 1, last, DETAIL_BLOCK_LINES, DETAIL_BLOCK_UNITS)];
  });
  return sorted([...head, ...sections]);
}

/** `/status`: the header bold, and each living task's state line bold. */
export function statusEntities(text: string): MessageEntity[] {
  return sorted(linesOf(text).flatMap((line, index) =>
    index === 0 || LIVE_STATE.test(line.text) ? entity("bold", line.start, line.end) : []));
}

/**
 * An approval or question card (`<task>: <prompt>\n<note>`): the first line bold — only its
 * `<task>:` prefix when the line itself is long — and a long body between it and the note
 * collapsed, so the note stays in sight.
 */
const promptEntities = (text: string): MessageEntity[] => {
  const lines = linesOf(text);
  if (lines.length < 2) return entity("bold", 0, text.length);
  const first = lines[0]!;
  const note = lines.at(-1)!;
  const colon = first.text.indexOf(": ");
  const longFirst = first.text.length > PROMPT_BLOCK_UNITS && colon !== -1;
  const bold = entity("bold", first.start, longFirst ? first.start + colon + 1 : first.end);
  const bodyStart = longFirst ? first.start + colon + 2 : lines[1]!.start;
  const bodyEnd = note.start - 1;
  if (bodyEnd <= bodyStart) return bold;
  const bodyLines = text.slice(bodyStart, bodyEnd).split("\n").length;
  const long = bodyLines >= PROMPT_BLOCK_LINES || bodyEnd - bodyStart > PROMPT_BLOCK_UNITS;
  return sorted([...bold, ...(long ? entity("expandable_blockquote", bodyStart, bodyEnd) : [])]);
};

export const approvalEntities = (text: string): MessageEntity[] => promptEntities(text);

export const questionEntities = (text: string): MessageEntity[] => promptEntities(text);
