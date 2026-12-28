// Memory overlap facts (k-memoverlap-1): deterministic facts about the agent's own notes under
// `<personaDir>/memory/`: identical lines found in two or more note files, and pairs of topic notes whose
// term sets overlap strongly (Szymkiewicz-Simpson coefficient over `tokenize()` terms). The host counts and
// orders; it never judges or advises (K3), calls no model and reads nothing outside `memory/`.
//
// Callers: ops/dream-turn.ts (the `[overlap]` block of the dream). A test passes a temp persona directory.

import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tokenize } from "./text-search";

/** The dream's `[overlap]` block holds at most this many characters. */
export const OVERLAP_BLOCK_CAP = 1500;
/** A normalized line shorter than this is never counted as a duplicate. */
export const DUPLICATE_MIN_CHARS = 12;
/** A topic pair counts when its shared terms are at least this share of the smaller file's terms. */
export const PAIR_OVERLAP_MIN_RATIO = 0.45;
/** A topic pair counts only with at least this many shared terms. */
export const PAIR_OVERLAP_MIN_TERMS = 6;
/** A note file larger than this is not read. */
const MAX_FILE_BYTES = 256 * 1024;
/** A duplicate line's excerpt is cut to this many characters. */
const EXCERPT_CUT = 100;
/** A daily note's file name. */
const DAILY = /^\d{4}-\d{2}-\d{2}\.md$/;
/** A leading bullet, then an optional leading time (`HH:MM`) or date (`YYYY-MM-DD`). */
const BULLET = /^[-*]\s+/;
const STAMP = /^(?:\d{1,2}:\d{2}|\d{4}-\d{2}-\d{2})\s+/;

export type DuplicateLine = { text: string; excerpt: string; places: { file: string; line: number }[] };
export type OverlapPair = { a: string; b: string; shared: number; ratio: number };

const byText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

/** A line without its bullet and leading time or date, with single spaces; empty when nothing is left. */
const stripped = (line: string): string =>
  line.trim().replace(BULLET, "").replace(STAMP, "").replace(/\s+/g, " ").trim();

/** The plain `.md` files directly under `memory/` with their text, by name; empty when `memory/` is missing or a symlink. */
export function readNotes(personaDir: string): { name: string; text: string }[] {
  const dir = join(personaDir, "memory");
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (stat === undefined || stat.isSymbolicLink() || !stat.isDirectory()) return [];
  const notes: { name: string; text: string }[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true, encoding: "utf8" })) {
    if (!entry.isFile() || entry.name.startsWith(".") || !entry.name.endsWith(".md") || entry.name === "INDEX.md") continue;
    const path = join(dir, entry.name);
    const file = lstatSync(path, { throwIfNoEntry: false });
    if (file === undefined || !file.isFile() || file.size > MAX_FILE_BYTES) continue;
    notes.push({ name: entry.name, text: readFileSync(path, "utf8") });
  }
  return notes.sort((left, right) => byText(left.name, right.name));
}

/** Normalized lines found in two or more distinct files: most files first, then by text. */
export function duplicateLines(notes: readonly { name: string; text: string }[]): DuplicateLine[] {
  const groups = new Map<string, DuplicateLine>();
  for (const note of notes) {
    note.text.split("\n").forEach((raw, index) => {
      const plain = stripped(raw);
      const text = plain.toLowerCase();
      if (text.length < DUPLICATE_MIN_CHARS) return;
      const group = groups.get(text) ?? { text, excerpt: plain.slice(0, EXCERPT_CUT), places: [] };
      if (!group.places.some((place) => place.file === note.name)) group.places.push({ file: note.name, line: index + 1 });
      groups.set(text, group);
    });
  }
  return [...groups.values()]
    .filter((group) => group.places.length >= 2)
    .map((group) => ({ ...group, places: [...group.places].sort((left, right) => byText(left.file, right.file)) }))
    .sort((left, right) => right.places.length - left.places.length || byText(left.text, right.text));
}

/** Pairs of topic notes (daily notes excluded) whose term sets overlap past both thresholds. */
export function overlapPairs(notes: readonly { name: string; text: string }[]): OverlapPair[] {
  const topics = notes.filter((note) => !DAILY.test(note.name)).map((note) => ({ name: note.name, terms: new Set(tokenize(note.text)) }));
  const pairs: OverlapPair[] = [];
  for (let i = 0; i < topics.length; i++) {
    for (let j = i + 1; j < topics.length; j++) {
      const [first, second] = byText(topics[i]!.name, topics[j]!.name) < 0 ? [topics[i]!, topics[j]!] : [topics[j]!, topics[i]!];
      const smaller = Math.min(first.terms.size, second.terms.size);
      if (smaller === 0) continue;
      let shared = 0;
      for (const term of first.terms) if (second.terms.has(term)) shared++;
      const ratio = shared / smaller;
      if (shared >= PAIR_OVERLAP_MIN_TERMS && ratio >= PAIR_OVERLAP_MIN_RATIO) pairs.push({ a: first.name, b: second.name, shared, ratio });
    }
  }
  return pairs.sort((left, right) => right.ratio - left.ratio || right.shared - left.shared
    || byText(left.a, right.a) || byText(left.b, right.b));
}

/** The header, then whole lines up to `cap` characters; a cut ends with `... (+N more)`. */
const capLines = (header: string, lines: readonly string[], cap: number): string => {
  const kept = [header];
  let used = header.length;
  for (const [index, line] of lines.entries()) {
    const tail = `... (+${lines.length - index} more)`;
    const last = index === lines.length - 1;
    if (used + 1 + line.length > cap || (!last && used + 1 + line.length + 1 + tail.length > cap)) return [...kept, tail].join("\n");
    kept.push(line);
    used += 1 + line.length;
  }
  return kept.join("\n");
};

/** The dream's `[overlap]` block, at most 1500 characters; empty when no duplicate line and no overlapping pair exists. */
export function memoryOverlapBlock(personaDir: string): string {
  const notes = readNotes(personaDir);
  const duplicates = duplicateLines(notes);
  const pairs = overlapPairs(notes);
  if (duplicates.length === 0 && pairs.length === 0) return "";
  return capLines(
    `[overlap] The host's facts over memory/*.md: ${duplicates.length} lines found in 2 or more files (bullets, leading times and dates and case ignored), ${pairs.length} topic file pairs sharing at least ${PAIR_OVERLAP_MIN_TERMS} terms and ${Math.round(PAIR_OVERLAP_MIN_RATIO * 100)}% of the smaller file's terms:`,
    [
      ...duplicates.map((group) => `same line: ${group.places.map((place) => `memory/${place.file}:${place.line}`).join(", ")}: ${group.excerpt}`),
      ...pairs.map((pair) => `term overlap: memory/${pair.a} <-> memory/${pair.b}: ${pair.shared} shared terms (${Math.round(pair.ratio * 100)}%)`),
    ],
    OVERLAP_BLOCK_CAP,
  );
}
