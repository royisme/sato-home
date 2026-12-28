// The brain's index of its own skill library (k-skillindex-1): one row per
// `<skillRoot>/skills/<slug>/SKILL.md`, built by the host from each file's front matter so the index never
// misses a skill and never names one that is gone (docs/arch/kernel-parts.md). Rows are in name order only;
// the host ranks, filters and recommends nothing (K2/K3). A skill moved to `<skillRoot>/archive/` is outside
// `skills/`, so it leaves this index as it leaves the executor's loading.
//
// Caller: `wiring/controller.ts` gives `skillIndex` to `controller/context.ts`, which places the block in a
// brain turn's trailing facts beside `[features]`. A test passes a temporary skill root.

import { closeSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { join } from "node:path";

/** The longest `[skills]` block in characters, omission line included (k-skillindex-1). */
export const SKILL_INDEX_CAP = 2000;

/** The longest description summary in code points; a longer one is cut at a word and ends with "...". */
const DESCRIPTION_CAP = 160;

/** The longest name in code points; a longer one is cut. */
const NAME_CAP = 64;

/** Bytes read from the start of a SKILL.md: front matter sits at the top, so the rest is never read. */
const READ_PREFIX = 16 * 1024;

/** The header line of the block (k-skillindex-1). */
const HEADER = "[skills] Skills in skill-lib/skills/ (read SKILL.md for details):";

/** YAML block-scalar indicators: the value is on the indented lines after the key. Must not match a plain value. */
const BLOCK_SCALAR = /^[>|][+-]?$/;

/** A line with leading indentation; must not match an unindented key or an empty line. */
const INDENTED = /^[ \t]/;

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

/** One value cleaned for a row: controls become spaces, surrounding quotes go, whitespace is collapsed. */
const clean = (value: string): string => {
  const flat = value.replace(CONTROLS, " ").replace(/\s+/g, " ").trim();
  return flat.replace(/^(["'])(.*)\1$/, "$2").replace(/^["']/, "").trim();
};

/** Cuts text to `cap` code points: at the last space past half the cap, with "..." appended. */
const clip = (text: string, cap: number): string => {
  const points = [...text];
  if (points.length <= cap) return text;
  const head = points.slice(0, cap - 3).join("");
  const space = head.lastIndexOf(" ");
  return `${(space > head.length / 2 ? head.slice(0, space) : head).trimEnd()}...`;
};

/** The first non-empty line of a front-matter key's value: inline, or the first indented line after it. */
const firstLine = (lines: readonly string[], key: string): string | undefined => {
  const index = lines.findIndex((line) => line.startsWith(`${key}:`));
  if (index < 0) return undefined;
  const inline = lines[index]!.slice(key.length + 1).trim();
  if (inline !== "" && !BLOCK_SCALAR.test(inline)) return clean(inline) || undefined;
  const next = lines.slice(index + 1).find((line) => line.trim() !== "");
  return next === undefined || !INDENTED.test(next) ? undefined : clean(next) || undefined;
};

/** One skill's name and description summary; undefined when its SKILL.md is missing, a link or unreadable. `agent/skill-read.ts` finds a skill by this name. */
export const skillEntry = (skillsDir: string, slug: string): { name: string; description?: string } | undefined => {
  const file = join(skillsDir, slug, "SKILL.md");
  try {
    if (!lstatSync(file).isFile()) return undefined;
  } catch {
    return undefined;
  }
  const text = readPrefix(file);
  if (text === undefined) return undefined;
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const close = lines[0] === "---" ? lines.indexOf("---", 1) : -1;
  const front = close < 0 ? [] : lines.slice(1, close);
  const description = firstLine(front, "description");
  return {
    name: clip(firstLine(front, "name") ?? slug, NAME_CAP),
    ...(description === undefined ? {} : { description: clip(description, DESCRIPTION_CAP) }),
  };
};

/**
 * The `[skills]` block for a brain turn: one row per skill directory in `<skillRoot>/skills/`, skipping
 * dotfiles, links and non-directories, sorted by name (then slug) by code unit. At most `SKILL_INDEX_CAP`
 * characters; the rows that do not fit are counted in an omission line. Undefined when there is no skill.
 */
export function skillIndex(skillRoot: string): string | undefined {
  const skillsDir = join(skillRoot, "skills");
  let slugs: string[];
  try {
    slugs = readdirSync(skillsDir, { withFileTypes: true })
      .filter((entry) => !entry.name.startsWith(".") && entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return undefined;
  }
  const entries = slugs
    .flatMap((slug) => {
      const entry = skillEntry(skillsDir, slug);
      return entry === undefined ? [] : [{ slug, ...entry }];
    })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  if (entries.length === 0) return undefined;
  const rows = entries.map((entry) => `- ${entry.name}: ${entry.description ?? "(no description)"}`);
  const omission = (count: number) => `... and ${count} more in skill-lib/skills/`;
  const kept = [HEADER];
  for (const [index, row] of rows.entries()) {
    const rest = rows.length - index - 1;
    const candidate = [...kept, row, ...(rest > 0 ? [omission(rest)] : [])].join("\n");
    if (candidate.length > SKILL_INDEX_CAP) return [...kept, omission(rows.length - index)].join("\n");
    kept.push(row);
  }
  return kept.join("\n");
}
