// The hashline engine (k-hashline-1): every line of a file gets a `LINE#ID` tag, two letters from a
// hash of its content, so a model can name lines to change without quoting their text, and an edit whose
// tags no longer match the file on disk is refused before anything changes. Pure text in, text out;
// only controller/brain-hashline-tools.ts calls it, and its test calls it directly. Ported from the
// pattern of Alma's electron/tools/hashline.ts.

import { createHash } from "node:crypto";

/** Sixteen uppercase letters a model does not confuse with digits or each other; two of them make one tag (256 values). */
export const NIBBLE_ALPHABET = "ZPMQVRWSNKTXJBYH";

/** A letter or digit; a line without one (blank, a brace) mixes its line number in, so such lines do not share one tag. */
const HAS_ALNUM = /[\p{L}\p{N}]/u;
/** Horizontal whitespace, removed before hashing so re-indentation alone does not change a tag; it must not match a line break. */
const HORIZONTAL_SPACE = /[ \t\f\v\u{A0}\u{2000}-\u{200B}\u{3000}]+/gu;
/**
 * A tag reference: optional diff marks (`>`, `+`, `-`) and spaces, the line number, `#`, two
 * letters, then optionally `:` and the copied line text. It must not match a tag with one letter or
 * a lowercase one.
 */
const TAG = /^\s*[>+-]*\s*(\d+)\s*#\s*([A-Z]{2})(?::.*)?\s*$/s;
/** Lines of context shown around a mismatched line. */
const CONTEXT_LINES = 2;

export type Anchor = { line: number; hash: string };

export type HashlineEdit =
  | { op: "replace"; pos: Anchor; end?: Anchor; lines: string[] }
  | { op: "append"; pos?: Anchor; lines: string[] }
  | { op: "prepend"; pos?: Anchor; lines: string[] };

/** The two-letter tag of one line. */
export function computeLineHash(lineNumber: number, line: string): string {
  const content = line.replace(/\r$/, "");
  const normalized = content.replace(HORIZONTAL_SPACE, "");
  const seed = HAS_ALNUM.test(content) ? normalized : `${lineNumber}:${normalized}`;
  const byte = createHash("md5").update(seed, "utf8").digest()[0]!;
  return NIBBLE_ALPHABET[byte >> 4]! + NIBBLE_ALPHABET[byte & 15]!;
}

export const formatLineTag = (lineNumber: number, line: string): string => `${lineNumber}#${computeLineHash(lineNumber, line)}`;

/** Each line of `text` as `LINE#ID:text`, numbered from `startLine`. */
export function formatHashLines(text: string, startLine = 1): string {
  return text.split("\n").map((line, index) => `${formatLineTag(startLine + index, line)}:${line.replace(/\r$/, "")}`).join("\n");
}

/** The anchor a `LINE#ID` reference names; a malformed reference throws with the form it expects. */
export function parseTag(ref: string): Anchor {
  const match = TAG.exec(ref);
  if (match === null) throw new Error(`invalid line reference "${ref}": expected LINE#ID, such as 12#${NIBBLE_ALPHABET.slice(0, 2)}`);
  const line = Number(match[1]);
  const hash = match[2]!;
  if (!Number.isSafeInteger(line) || line < 1) throw new Error(`invalid line reference "${ref}": the line number starts at 1`);
  if ([...hash].some((letter) => !NIBBLE_ALPHABET.includes(letter))) {
    throw new Error(`invalid line reference "${ref}": an ID uses only the letters ${NIBBLE_ALPHABET}`);
  }
  return { line, hash };
}

export type Mismatch = { line: number; expected: string; actual: string };

/** Anchors that no longer match the file; the message shows the current tags around each, so a retry needs no new read. */
export class HashlineMismatchError extends Error {
  readonly mismatches: readonly Mismatch[];
  constructor(mismatches: readonly Mismatch[], fileLines: readonly string[]) {
    const changed = new Set(mismatches.map((mismatch) => mismatch.line));
    const shown = new Set<number>();
    for (const line of changed) {
      for (let n = Math.max(1, line - CONTEXT_LINES); n <= Math.min(fileLines.length, line + CONTEXT_LINES); n++) shown.add(n);
    }
    const blocks: string[] = [];
    let previous = 0;
    for (const n of [...shown].sort((a, b) => a - b)) {
      if (previous !== 0 && n > previous + 1) blocks.push("...");
      blocks.push(`${changed.has(n) ? ">>> " : "    "}${formatLineTag(n, fileLines[n - 1]!)}:${fileLines[n - 1]!}`);
      previous = n;
    }
    const list = mismatches.map((mismatch) => `${mismatch.line}#${mismatch.expected} is now ${mismatch.line}#${mismatch.actual}`).join(", ");
    super(`${mismatches.length} line reference(s) no longer match the file (${list}). Nothing was changed. Current lines (>>> marks the changed ones):\n${blocks.join("\n")}`);
    this.name = "HashlineMismatchError";
    this.mismatches = mismatches;
  }
}

/** Where one edit acts, in lines of the original file: `[from, to)` replaced, or an insertion before index `from`. */
type Placed = { edit: HashlineEdit; index: number; key: number; rank: number; from: number; to: number };
/** At one line, applied bottom-up: an append, then the replace, then a prepend, so no index moves under another. */
const RANK = { append: 0, replace: 1, prepend: 2 } as const;

/**
 * Apply every edit at once against the original line numbers. Every anchor and range is checked
 * before anything changes; a stale anchor throws HashlineMismatchError, a bad range or overlap an Error.
 * Line endings (\r\n or \n) and the final newline are kept.
 */
export function applyHashlineEdits(text: string, edits: readonly HashlineEdit[]): { content: string; firstChangedLine: number | undefined; changedLines: number } {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const trailing = text.endsWith(eol);
  const body = trailing ? text.slice(0, -eol.length) : text;
  const fileLines = text === "" ? [] : body.split(eol);
  const count = fileLines.length;
  const mismatches: Mismatch[] = [];
  const check = (anchor: Anchor): void => {
    if (anchor.line > count) throw new Error(`line ${anchor.line} is past the end of the file (${count} lines). Nothing was changed.`);
    const actual = computeLineHash(anchor.line, fileLines[anchor.line - 1]!);
    if (actual !== anchor.hash && !mismatches.some((mismatch) => mismatch.line === anchor.line)) {
      mismatches.push({ line: anchor.line, expected: anchor.hash, actual });
    }
  };
  const placed: Placed[] = edits.map((edit, index) => {
    if (edit.op === "replace") {
      check(edit.pos);
      const end = edit.end ?? edit.pos;
      if (edit.end !== undefined) check(edit.end);
      if (end.line < edit.pos.line) throw new Error(`a range ends at line ${end.line}, before its start at line ${edit.pos.line}. Nothing was changed.`);
      return { edit, index, key: edit.pos.line, rank: RANK.replace, from: edit.pos.line - 1, to: end.line };
    }
    if (edit.pos !== undefined) check(edit.pos);
    if (edit.op === "append") {
      const at = edit.pos?.line ?? count;
      return { edit, index, key: at, rank: RANK.append, from: at, to: at };
    }
    const at = edit.pos?.line ?? 1;
    return { edit, index, key: at, rank: RANK.prepend, from: at - 1, to: at - 1 };
  });
  const replaces = placed.filter((item) => item.edit.op === "replace");
  for (const item of placed) {
    const clash = replaces.find((range) => range !== item && (item.edit.op === "replace"
      ? item.from < range.to && range.from < item.to
      : item.from > range.from && item.from < range.to));
    if (clash !== undefined) {
      throw new Error(`two edits overlap at lines ${clash.from + 1}-${clash.to}: give each line to one edit. Nothing was changed.`);
    }
  }
  if (mismatches.length > 0) throw new HashlineMismatchError(mismatches, fileLines);
  const next = [...fileLines];
  let changedLines = 0;
  // Bottom-up, so an edit never moves the lines of one not yet applied; equal places keep their given order.
  const ordered = [...placed].sort((a, b) => b.key - a.key || a.rank - b.rank || b.index - a.index);
  for (const item of ordered) {
    const lines = item.edit.lines.flatMap((line) => line.split(/\r?\n/));
    next.splice(item.from, item.to - item.from, ...lines);
    changedLines += Math.max(item.to - item.from, lines.length);
  }
  const top = placed.length === 0 ? undefined : Math.min(...placed.map((item) => item.from + 1));
  const firstChangedLine = top === undefined || next.length === 0 ? undefined : Math.min(top, next.length);
  const content = next.length === 0 ? "" : next.join(eol) + (trailing || text === "" ? eol : "");
  return { content, firstChangedLine, changedLines };
}
