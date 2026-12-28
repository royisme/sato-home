// The brain's directory of its own topic notes (k-topicindex-1): one row per regular `memory/<name>.md`,
// built by the host from each file's first non-empty line, taken verbatim (controls stripped, whitespace
// collapsed, clipped), never summarized or rewritten. Rows are in file-name order only; the host ranks,
// filters and recommends nothing (K2/K3). `INDEX.md`, `wakeup.md`, daily notes, `archive/` and links are
// not topic notes, and no file is ever written here.
//
// Caller: `wiring/controller.ts` gives `topicIndex` to `controller/context.ts`, which places the block in a
// brain turn's trailing facts right after `[skills]`. A test passes a temporary memory directory.

import { closeSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { join } from "node:path";

/** The longest `[topics]` block in characters, omission line included (k-topicindex-1). */
export const TOPIC_INDEX_CAP = 2000;

/** The longest first line of a note in code points; a longer one is cut and ends with "...". */
export const TOPIC_HEAD_CAP = 150;

/** Bytes read from the start of a note: only its first non-empty line is used. */
const READ_PREFIX = 8 * 1024;

/** The largest note that is listed, in bytes; a bigger file is skipped. */
const MAX_FILE_BYTES = 256 * 1024;

/** The header line of the block (k-topicindex-1). */
const HEADER = "[topics] Topic notes in memory/ (read with memory_read):";

/** Files in `memory/` that are not topic notes. */
const NOT_TOPICS = new Set(["INDEX.md", "wakeup.md"]);

/** A daily note's name; must not match a topic name such as `2026-12.md` or `x-2026-12-01.md`. */
const DAILY = /^\d{4}-\d{2}-\d{2}\.md$/;

/** Control characters (C0, DEL, C1) removed from a row; must not match a printable character or a space. */
const CONTROLS = /[\x00-\x1f\x7f-\x9f]/g;

/** The first bytes of a regular file as text; undefined when it cannot be read. */
const readPrefix = (path: string): string | undefined => {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const buffer = Buffer.alloc(READ_PREFIX);
    const read = readSync(fd, buffer, 0, READ_PREFIX, 0);
    return buffer.subarray(0, read).toString("utf8");
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
};

/** Cuts text to `TOPIC_HEAD_CAP` code points, with "..." appended when cut. */
const clip = (text: string): string => {
  const points = [...text];
  return points.length <= TOPIC_HEAD_CAP ? text : `${points.slice(0, TOPIC_HEAD_CAP - 3).join("").trimEnd()}...`;
};

/** The note's first non-empty line, cleaned and clipped; "" when the file is blank. */
const headLine = (text: string): string => {
  for (const line of text.split(/\r?\n/)) {
    const flat = line.replace(CONTROLS, " ").replace(/\s+/g, " ").trim();
    if (flat !== "") return clip(flat);
  }
  return "";
};

/** One note's row; undefined when the file is not a regular file, too big or unreadable. */
const topicRow = (memoryDir: string, name: string): string | undefined => {
  const file = join(memoryDir, name);
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return undefined;
  } catch {
    return undefined;
  }
  const text = readPrefix(file);
  if (text === undefined) return undefined;
  const head = headLine(text);
  return head === "" ? `- memory/${name}` : `- memory/${name}: ${head}`;
};

/**
 * The `[topics]` block for a brain turn: one row per regular `.md` file directly in `memoryDir`, skipping
 * `INDEX.md`, `wakeup.md`, daily notes, dotfiles, links, directories and files over 256 KB, sorted by file
 * name by code unit. At most `TOPIC_INDEX_CAP` characters; the rows that do not fit are counted in an
 * omission line. Undefined when the directory is missing or a link, or holds no topic note.
 */
export function topicIndex(memoryDir: string): string | undefined {
  let names: string[];
  try {
    if (!lstatSync(memoryDir).isDirectory()) return undefined;
    names = readdirSync(memoryDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".md") && !entry.name.startsWith("."))
      .map((entry) => entry.name)
      .filter((name) => !NOT_TOPICS.has(name) && !DAILY.test(name));
  } catch {
    return undefined;
  }
  names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const rows = names.flatMap((name) => topicRow(memoryDir, name) ?? []);
  if (rows.length === 0) return undefined;
  const omission = (count: number) => `... (+${count} more topic notes)`;
  const kept = [HEADER];
  for (const [index, row] of rows.entries()) {
    const rest = rows.length - index - 1;
    const candidate = [...kept, row, ...(rest > 0 ? [omission(rest)] : [])].join("\n");
    if (candidate.length > TOPIC_INDEX_CAP) return [...kept, omission(rows.length - index)].join("\n");
    kept.push(row);
  }
  return kept.join("\n");
}
