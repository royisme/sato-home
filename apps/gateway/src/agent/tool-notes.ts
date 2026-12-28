// Tool-note lists, file-tool refusals and the one-time split (k-toolnotes-1). Callers: executor/brief.ts,
// skill-review.ts, skill-loop.ts, wiring/jobs.ts and the pi, Claude and brain file gates. The pi gate
// loads this inside pi's process: imports are only node:fs, node:path and ../claude/scope.
// Tests replace the library with a temporary directory; the host never authors a note's text.

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { inside, library, target, type Scope } from "../claude/scope";

/** One agent-owned note per file. */
export const NOTES_DIR = "tool-notes";
/** The flat file no longer read by briefs. */
export const RETIRED_FILE = "TOOLS.md";
/** The unchanged original kept after splitting. */
export const SPLIT_FILE = "TOOLS.before-split.md";
/** Maximum joined list length in a brief. */
export const NOTES_LIST_CAP = 4000;
/** Maximum title length in a list line. */
export const NOTE_TITLE_CAP = 150;
/** The original scaffold's header, accepted as a split preamble. */
export const TOOLS_HEADER = "# Notes on this machine's CLIs: what each is for and how to use it well.\n";

/** No upper case, nested paths or extensions other than .md. */
const NOTE_NAME = /^[a-z0-9-]{1,60}\.md$/;
/** A body line or a heading without separating whitespace is not a title. */
const NOTE_HEADING = /^#{1,6}[ \t]+\S/;
const firstLine = (text: string) => text.split("\n", 1)[0]!.replace(/\r$/, "");
// Only a leading heading marker is removed; hashes in ordinary text stay intact.
const titleOf = (text: string) => firstLine(text).replace(/^#+[ \t]*/, "").trim();

/** Build the list from regular note files, optionally previewing one write. Read failures propagate. */
export function noteList(dir: string, change?: { name: string; text: string }): string[] {
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  names = names.filter((name) => NOTE_NAME.test(name) && statSync(join(dir, name)).isFile());
  if (change !== undefined && !names.includes(change.name)) names.push(change.name);
  return names.sort().flatMap((name) => {
    const text = name === change?.name ? change.text : readFileSync(join(dir, name), "utf8");
    return text.trim() === "" ? [] : [`- ${name.slice(0, -3)}: ${titleOf(text).slice(0, NOTE_TITLE_CAP)}`];
  });
}

/** Read afresh for every brief; unreadable notes never prevent a task from starting. */
export function toolNotes(root: string): string {
  try {
    const dir = join(root, NOTES_DIR);
    if (!existsSync(dir)) return "";
    const lines = noteList(dir);
    const kept: string[] = [];
    for (const line of lines) {
      if ([...kept, line].join("\n").length > NOTES_LIST_CAP) break;
      kept.push(line);
    }
    const left = lines.length - kept.length;
    const body = left > 0 ? [...kept, `(${left} more notes are not listed; their files are in \`${dir}/\`)`].join("\n")
      : kept.join("\n") || "(no notes yet)";
    return `Tool notes: your notes on this machine's tools, one note per file in \`${dir}/\`. Each line below is one note's name and its first line; the whole note is \`${dir}/<name>.md\`. A note's name is a-z, 0-9 and - (at most 60), its first line is a Markdown heading of at most ${NOTE_TITLE_CAP} characters, and an empty note is not listed. This list holds at most ${NOTES_LIST_CAP} characters: a write that would make it longer is refused.\n${body}`;
  } catch {
    // A missing or unreadable notes directory must not prevent a task from starting.
    return "";
  }
}

export type NotesWrite = { path: string; content: string }
  | { path: string; edits: { oldText: string; newText: string }[]; replaceAll?: boolean };

/** Enforce note shape and refuse list growth past the cap; body edits and shrinking remain possible. */
export function toolNotesRefusal(scope: Scope, write: NotesWrite): string | undefined {
  if (scope.skillRoot === undefined) return undefined;
  const lib = library(scope)!;
  const dir = join(lib, NOTES_DIR);
  const path = target(scope, write.path);
  if (path === join(lib, RETIRED_FILE)) return `\`TOOLS.md\` is no longer read: every task's brief lists the tool notes in \`${dir}/\`, one note per file. Nothing was written.`;
  if (!inside(path, dir) || path === dir) return undefined;
  if (dirname(path) !== dir || !NOTE_NAME.test(basename(path))) return `A tool note is one file \`${dir}/<name>.md\`, its name of a-z, 0-9 and - and at most 60 characters. Nothing was written.`;
  let current = "";
  try {
    current = readFileSync(path, "utf8");
  } catch (error) {
    // Only absence means empty; an unreadable file cannot safely authorize growth.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const next = "content" in write ? write.content : write.edits.reduce((text, edit) => {
    if (write.replaceAll && edit.oldText === "") return text;
    return write.replaceAll ? text.split(edit.oldText).join(edit.newText) : text.replace(edit.oldText, () => edit.newText);
  }, current);
  if (next.trim() !== "" && (!NOTE_HEADING.test(firstLine(next)) || titleOf(next).length > NOTE_TITLE_CAP))
    return `A tool note's first line is a Markdown heading of at most ${NOTE_TITLE_CAP} characters: it is the note's line in every task's brief. Nothing was written.`;
  const now = noteList(dir).join("\n").length;
  const after = noteList(dir, { name: basename(path), text: next }).join("\n").length;
  if (after > NOTES_LIST_CAP && after > now) return `The tool-notes list in every task's brief would be ${after} characters; its cap is ${NOTES_LIST_CAP}. Nothing was written.`;
  return undefined;
}

/** Split only the recognized scaffold, preserving every section byte and the original file. */
export function splitToolsFile(root: string): { split: number } | { skipped: "exists" | "preamble" } | undefined {
  const source = join(root, RETIRED_FILE);
  if (!existsSync(source) || !lstatSync(source).isFile() || existsSync(join(root, NOTES_DIR))) return undefined;
  if (existsSync(join(root, SPLIT_FILE))) return { skipped: "exists" };
  const text = readFileSync(source, "utf8");
  // Only level-two headings at line starts split sections, never ### or inline ##.
  const starts = [...text.matchAll(/^## /gm)].map((match) => match.index);
  const preamble = text.slice(0, starts[0] ?? text.length).trim();
  if (preamble !== "" && preamble !== TOOLS_HEADER.trim()) return { skipped: "preamble" };
  const staging = join(root, NOTES_DIR + ".split");
  mkdirSync(staging, { recursive: true });
  const names = new Set<string>();
  starts.forEach((start, index) => {
    const section = text.slice(start, starts[index + 1] ?? text.length);
    // Non-ASCII title runs become separators, not filename characters.
    const base = firstLine(section).slice(3).trim().toLowerCase().replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "").slice(0, 60).replace(/-+$/, "") || "note";
    let name = base;
    for (let suffix = 2; names.has(name); suffix++) {
      const tail = `-${suffix}`;
      name = base.slice(0, 60 - tail.length) + tail;
    }
    names.add(name);
    writeFileSync(join(staging, `${name}.md`), section);
  });
  renameSync(staging, join(root, NOTES_DIR));
  renameSync(source, join(root, SPLIT_FILE));
  return { split: starts.length };
}
