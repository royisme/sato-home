// OPEN.md for the Today sheet's 笔记 tab (s-ui-a): the three sections the dream pass maintains
// (`## Open threads`, `## Boundaries`, `## Start next time with`, dream-model's rules). The file is
// the owner's and the dream's — this file only reads it. Caller: run.ts holds the last read
// (refreshed on start and after each dream pass) and hands it to the loop as `VoiceLoopOptions.notes`.

import { readFile, stat } from "node:fs/promises";

/** The three sections, each its bullet lines without the "- ", and the file's mtime. */
export type OpenNotes = { open: string[]; boundaries: string[]; next: string[]; updatedAt: number };

type Section = keyof Omit<OpenNotes, "updatedAt">;

/** The heading each known section starts with; any other heading ends the section in progress. */
const HEADING: Record<string, Section> = {
  "## Open threads": "open",
  "## Boundaries": "boundaries",
  "## Start next time with": "next",
};

/**
 * The "- " bullet lines under each of the three headings; a line under no heading, or under one the
 * dream never writes, is left out. Prose between bullets is ignored.
 */
export function parseOpenNotes(text: string, updatedAt: number): OpenNotes {
  const notes: OpenNotes = { open: [], boundaries: [], next: [], updatedAt };
  let section: Section | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("#")) {
      section = HEADING[line];
      continue;
    }
    if (section !== undefined && line.startsWith("- ")) notes[section].push(line.slice(2).trim());
  }
  return notes;
}

/**
 * The file's sections and its mtime; null when there is nothing to read yet (no file, or one that
 * cannot be read) — the sheet shows the empty state, never a failed page.
 */
export async function readOpenNotes(path: string): Promise<OpenNotes | null> {
  try {
    const [text, info] = await Promise.all([readFile(path, "utf8"), stat(path)]);
    return parseOpenNotes(text, info.mtimeMs);
  } catch {
    return null;
  }
}
