// Recent notes: the daily notes of today and the two local days before, carried by every turn as
// the `recent-notes` prompt section of the `homeagent-memory` extension (k-mem-3,
// docs/architecture.md section 2a, seam 8).
//
// Three rules shape this file:
// - The window is chosen by date, never by relevance: no search runs for it, so it survives a
//   rotation, a reset and a restart the way the owner's own memory does.
// - The text changes only when a note file does. pi-durable stores sections positionally and
//   resends only a changed one, so a new note costs one resend of this section and the rest of the
//   prompt keeps its cache. The current time is never part of the text.
// - Nothing here reads outside `<memoryDir>`: a symlinked directory or file is skipped, as
//   `memory.ts` does, and a missing file contributes nothing.

import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { defineExtension, section } from "@earendil-works/pi-durable";
import { noteDate, type Stage } from "./memory";

/** The section's character cap: three days of short notes, past which the oldest lines go. */
export const RECENT_NOTES_CAP = 3000;

/** How many local days the window holds, today included. */
const DAYS = 3;

/** `lstat` as a value: `undefined` when the path is not there. */
const lstatOrUndefined = (path: string) => {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
};

/** The daily file names of today and the two local days before, oldest first. */
const recentDates = (now: Date): string[] =>
  Array.from({ length: DAYS }, (_, index) =>
    // Noon keeps the day right across a daylight-saving shift.
    noteDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() - (DAYS - 1) + index, 12)),
  );

/** One day's note file as stored, or `undefined` when there is no readable plain file. */
const readNote = (path: string): string | undefined => {
  const stat = lstatOrUndefined(path);
  if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) return undefined;
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return undefined;
  }
};

/**
 * The window's text, oldest day first, and how many days contributed to it. Past
 * `RECENT_NOTES_CAP` characters the oldest lines are dropped first, always whole lines, so a note
 * is either in the prompt or not; the newest lines are the ones that survive.
 */
export function recentNotes(memoryDir: string, now: Date): { text: string; files: number } {
  const dirStat = lstatOrUndefined(memoryDir);
  if (dirStat === undefined || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return { text: "", files: 0 };
  }
  const days = recentDates(now).flatMap((date) => {
    const body = readNote(join(memoryDir, `${date}.md`));
    return body === undefined || body === "" ? [] : [{ date, body }];
  });
  // A blank line keeps two days' notes apart; the first day starts without one.
  const lines = days.flatMap((day, index) =>
    [...(index === 0 ? [] : [""]), ...day.body.split(/\r?\n/)].map((text) => ({
      date: day.date,
      text,
    })),
  );
  // Over the cap, the oldest lines go first: dropping from the front keeps whole lines, never a cut.
  let total = lines.map((line) => line.text).join("\n").length;
  let from = 0;
  while (from < lines.length && total > RECENT_NOTES_CAP) {
    total -= (lines[from]!.text + "\n").length;
    from += 1;
  }
  const kept = lines.slice(from);
  return {
    text: kept.map((line) => line.text).join("\n").trim(),
    files: new Set(kept.map((line) => line.date)).size,
  };
}

/**
 * The `recent-notes` section. `undefined` omits it when no daily file in the window has notes; one
 * stage line reports the text's size the first time it is rendered and whenever a note changes it,
 * never the text itself.
 */
export function createRecentNotesSection(options: {
  memoryDir: string;
  now?: () => Date;
  onStage?: Stage;
}) {
  const now = options.now ?? (() => new Date());
  const onStage = options.onStage ?? (() => {});
  let shown: string | undefined;
  return section("recent-notes", () => {
    const notes = recentNotes(options.memoryDir, now());
    if (notes.text === "") {
      shown = undefined;
      return undefined;
    }
    if (notes.text !== shown) {
      shown = notes.text;
      onStage("recent_notes", { files: notes.files, chars: notes.text.length });
    }
    return notes.text;
  });
}

/** The `homeagent-memory` extension: one section, the recent notes of the memory directory. */
export const createRecentNotesExtension = (options: {
  memoryDir: string;
  now?: () => Date;
  onStage?: Stage;
}) => defineExtension({ name: "homeagent-memory", sections: [createRecentNotesSection(options)] });
