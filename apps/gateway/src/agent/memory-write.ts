// Guarded edits of core and topic memory files, of a thread's own file (`threads/<name>.md`,
// k-thread-1) and of a bot's (`bots/<name>.md`, k-bot-1), and the archive move of a note into `memory/archive/`
// (k-ftssearch-1); content decisions belong to the caller.
// It is the one writer of the persona files: the agent's `memory_edit` and the page's bot routes
// (`channels/page/bots.ts`, k-botstore-1) both call `editMemory`, the brain's file tools
// (`controller/brain-tools.ts`, d-braincap-1) call `personaCapRefusal`, and a space's rename on the page
// (`channels/page/page-spaces.ts`, k-spaceid-1) moves the space's file with `moveThreadFile`. It runs with no `await`, so two
// writes in the gateway never interleave; a caller that read a file names its version, and a file
// changed since then is refused; the content reaches the target by a rename, never half-written.
import { createHash, randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { inside, root, target, type Scope } from "../claude/scope";
import { AVATARS_DIR, listSnapshots, pruneSnapshots, snapshotName, snapshotPersona } from "./dream-persona";
import { capOf, stampToday } from "./dream-policy";
import { personaDirOf } from "./layout";
import { noteDate, scanSecrets, type AppendResult, type Stage } from "./memory";
import { BOTS_DIR, botOfFile, PERSONA_CAP, PERSONA_FILES, readThread, THREADS_DIR, threadOfFile, withHeader } from "./persona";

/** Daily notes (`memory/YYYY-MM-DD.md`) grow by append and are exempt from direct-write topic caps; must not match `memory/2026-12-26-notes.md` or `memory/2026-1-1.md`. */
const DAILY_NOTE = /^memory\/\d{4}-\d{2}-\d{2}\.md$/;

/** Compare one file's length against its cap; passing `currentLength` allows trimming or keeping an already-oversized file. */
function fileCapRefusal(file: string, nextLength: number, cap: number, currentLength?: number): string | undefined {
  if (nextLength <= cap) return undefined;
  if (currentLength !== undefined && nextLength <= currentLength) return undefined;
  return currentLength === undefined
    ? `${file} would be ${nextLength} characters; its cap is ${cap}`
    : `${file} would be ${nextLength} characters (now ${currentLength}); its cap is ${cap}. Nothing was written.`;
}

/** Compare the loaded core total against `PERSONA_CAP`; passing `current` allows trimming or keeping an already-oversized total. */
function coreCapRefusal(personaDir: string, file: string, content: string, current?: string): string | undefined {
  if (!PERSONA_FILES.some((name) => name === file)) return undefined;
  const total = loadedCoreChars(personaDir, file, content);
  if (total <= PERSONA_CAP) return undefined;
  if (current === undefined) return `the loaded core would be ${total} characters; its cap is ${PERSONA_CAP}`;
  const currentTotal = loadedCoreChars(personaDir, file, current);
  if (total <= currentTotal) return undefined;
  return `the loaded core would be ${total} characters (now ${currentTotal}); its cap is ${PERSONA_CAP}. Nothing was written.`;
}

/**
 * Refuse a direct write or edit under the persona directory that would grow a capped file or the
 * loaded core past its cap (d-braincap-1). Daily notes and uncapped files pass; shrinking or
 * keeping the current length stays allowed so oversized files can be trimmed back down.
 */
export function personaCapRefusal(scope: Scope, filePath: string, content: string): string | undefined {
  const runRoot = root(scope);
  const realPersona = target({ ...scope, cwd: runRoot }, personaDirOf(runRoot));
  const realPath = target(scope, filePath);
  if (!inside(realPath, realPersona) || realPath === realPersona) return undefined;
  const rawRel = realPath.slice(realPersona.length + 1);
  // Core names match case-insensitively because macOS APFS folds case on disk (`claude/policy.ts`).
  const core = PERSONA_FILES.find((name) => name.toLowerCase() === rawRel.toLowerCase());
  const file = core ?? rawRel;
  if (DAILY_NOTE.test(file)) return undefined;
  const cap = capOf(file);
  if (cap === undefined) return undefined;
  let current = "";
  try {
    current = readFileSync(realPath, "utf8");
  } catch (error) {
    // Only absence means empty; an unreadable file cannot safely authorize growth.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return `could not check the cap of ${file}: ${error instanceof Error ? error.message : String(error)}. Nothing was written.`;
    }
  }
  const refused = fileCapRefusal(file, content.length, cap, current.length);
  if (refused !== undefined) return refused;
  if (core === undefined) return undefined;
  try {
    return coreCapRefusal(realPersona, core, content, current);
  } catch (error) {
    return `could not check the loaded core cap for ${file}: ${error instanceof Error ? error.message : String(error)}. Nothing was written.`;
  }
}

/** `action: "archive"` (k-ftssearch-1) moves `memory/<name>.md` into `memory/archive/` and takes no text. */
export type MemoryEdit = { file: string; old_text?: string; new_text?: string; action?: "archive" };
export type EditResult =
  | { saved: true; file: string; op: "replace" | "write" | "remove" | "archive"; chars: number; cap: number; version: string; to?: string }
  | Exclude<AppendResult, { saved: true }>
  | { saved: false; kind: "stale"; message: string; version: string };

/** The version of a file that does not exist (k-botstore-1); no sha256 hex reads like it. */
export const ABSENT = "absent";

/** The version of a file's text: the sha256 hex of its UTF-8 bytes (k-botstore-1); a caller that writes from one read hashes that same text. */
export const versionOf = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** A file's version now (k-botstore-1): `absent` when `lstat` finds nothing, else the sha256 hex of the file read as UTF-8. */
export function fileVersion(path: string): string {
  return lstatSync(path, { throwIfNoEntry: false }) === undefined ? ABSENT : versionOf(readFileSync(path, "utf8"));
}

/**
 * Validate and save one edit. Every refusal happens before the snapshot or the write. `expected` is
 * the version the caller read (k-botstore-1): a file whose version is not that one now is refused
 * as `stale` with its version, and nothing is written. The memory tool passes none.
 */
export function editMemory(options: {
  personaDir: string;
  edit: MemoryEdit;
  now: Date;
  envValues: readonly string[];
  onStage: Stage;
  expected?: string;
}): EditResult {
  const { file, old_text, new_text } = options.edit;
  const cap = capOf(file);
  if (cap === undefined || !file.endsWith(".md")) return { saved: false, kind: "refused", message: "the file name is not allowed" };
  if (options.edit.action === "archive") return archiveMemory({ ...options, cap });
  const core = PERSONA_FILES.some((name) => name === file);
  const path = join(options.personaDir, file);
  // The temporary file of this write, once it may exist: removed when a later step fails.
  let temporary: string | undefined;
  try {
    // A thread's file lives in `threads/` and a bot's in `bots/` (k-bot-1), each made on its first write; that directory gets the check `memory/` gets.
    const sub = threadOfFile(file) !== undefined ? THREADS_DIR : botOfFile(file) !== undefined ? BOTS_DIR : "memory";
    for (const dir of core ? [options.personaDir] : [options.personaDir, join(options.personaDir, sub)]) {
      const stat = lstatSync(dir, { throwIfNoEntry: false });
      if (stat?.isSymbolicLink()) return { saved: false, kind: "refused", message: "the directory is a symlink" };
      if (stat !== undefined && !stat.isDirectory()) {
        return { saved: false, kind: "refused", message: "the path is not a directory" };
      }
    }
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) return { saved: false, kind: "refused", message: `${file} is a symlink` };
    if (stat !== undefined && !stat.isFile()) {
      return { saved: false, kind: "refused", message: `${file} is not a plain file` };
    }
    const existing = stat === undefined ? "" : readFileSync(path, "utf8");
    const version = stat === undefined ? ABSENT : versionOf(existing);
    if (options.expected !== undefined && options.expected !== version) {
      return { saved: false, kind: "stale", message: `${file} changed since it was read`, version };
    }
    const replacement = stampToday({ [file]: new_text ?? "" }, noteDate(options.now))[file]!;
    const remove = old_text === undefined && new_text === undefined;
    if (remove && core) return { saved: false, kind: "refused", message: `${file} is a core file and cannot be removed` };
    if (remove && stat === undefined) return { saved: false, kind: "refused", message: `${file} does not exist` };
    if (old_text !== undefined) {
      const count = old_text === "" ? existing.length + 1 : existing.split(old_text).length - 1;
      if (count !== 1) return { saved: false, kind: "refused", message: `old_text occurs ${count} times` };
    }
    const content = old_text === undefined ? replacement : existing.replace(old_text, () => replacement);
    if (core && content.trim() === "") return { saved: false, kind: "refused", message: `${file} would be empty` };
    const capError = fileCapRefusal(file, content.length, cap);
    if (capError !== undefined) return { saved: false, kind: "refused", message: capError };
    const pattern = scanSecrets(content, options.envValues);
    if (pattern !== undefined) return { saved: false, kind: "secret", pattern };
    const coreError = coreCapRefusal(options.personaDir, file, content);
    if (coreError !== undefined) return { saved: false, kind: "refused", message: coreError };
    dailySnapshot(options.personaDir, options.now, options.onStage);
    if (remove) {
      unlinkSync(path);
      const removedBot = botOfFile(file);
      if (removedBot !== undefined) dropAvatar(options.personaDir, removedBot);
    } else {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      // A temporary file in the target's own directory, then a rename over the target, so a reader sees the old file
      // or the new one and a crash leaves no half-written file (k-botstore-1). Its name does not end in `.md`, so
      // neither the snapshot's `copyDir` nor `noteFiles` takes it.
      temporary = join(dirname(path), `.${basename(path)}.${randomBytes(4).toString("hex")}.tmp`);
      writeFileSync(temporary, content, { encoding: "utf8", mode: 0o600 });
      renameSync(temporary, path);
    }
    return {
      saved: true, file, op: remove ? "remove" : old_text === undefined ? "write" : "replace",
      chars: content.length, cap, version: remove ? ABSENT : versionOf(content),
    };
  } catch {
    if (temporary !== undefined) {
      try {
        unlinkSync(temporary);
      } catch {
        // Nothing to remove: the write that failed never created the temporary file.
      }
    }
    return { saved: false, kind: "failed", message: `could not save ${file}` };
  }
}

/** The persona snapshot of the local day, before its first saved edit, and the pruning of old ones. */
function dailySnapshot(personaDir: string, now: Date, onStage: Stage): void {
  const today = snapshotName(now.getTime()).slice(0, 8);
  if (listSnapshots(personaDir).some((name) => name.startsWith(`${today}-`))) return;
  snapshotPersona(personaDir, now.getTime(), onStage);
  pruneSnapshots(personaDir, now.getTime(), onStage);
}

/** Where an archived note goes (k-ftssearch-1): out of the search's default and the daily notes, still on disk. */
const ARCHIVE_DIR = "memory/archive";

/**
 * Move `memory/<name>.md` to `memory/archive/<name>.md` (k-ftssearch-1), after the day's persona snapshot, so
 * the note leaves the default search but stays recoverable. Core, thread and bot files, a link, text arguments
 * and an archive file of that name already there are refused before anything is written.
 */
function archiveMemory(options: { personaDir: string; edit: MemoryEdit; now: Date; onStage: Stage; expected?: string; cap: number }): EditResult {
  const { file, old_text, new_text } = options.edit;
  if (old_text !== undefined || new_text !== undefined) return { saved: false, kind: "refused", message: "archive takes no old_text or new_text" };
  if (!/^memory\/[^/]+\.md$/.test(file)) return { saved: false, kind: "refused", message: `only a memory/ file can be archived, not ${file}` };
  const to = `${ARCHIVE_DIR}/${basename(file)}`;
  const path = join(options.personaDir, file);
  try {
    for (const dir of [options.personaDir, join(options.personaDir, "memory"), join(options.personaDir, ARCHIVE_DIR)]) {
      const stat = lstatSync(dir, { throwIfNoEntry: false });
      if (stat?.isSymbolicLink()) return { saved: false, kind: "refused", message: "the directory is a symlink" };
      if (stat !== undefined && !stat.isDirectory()) return { saved: false, kind: "refused", message: "the path is not a directory" };
    }
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat === undefined) return { saved: false, kind: "refused", message: `${file} does not exist` };
    if (stat.isSymbolicLink()) return { saved: false, kind: "refused", message: `${file} is a symlink` };
    if (!stat.isFile()) return { saved: false, kind: "refused", message: `${file} is not a plain file` };
    if (lstatSync(join(options.personaDir, to), { throwIfNoEntry: false }) !== undefined) {
      return { saved: false, kind: "refused", message: `${to} exists` };
    }
    const existing = readFileSync(path, "utf8");
    const version = versionOf(existing);
    if (options.expected !== undefined && options.expected !== version) {
      return { saved: false, kind: "stale", message: `${file} changed since it was read`, version };
    }
    dailySnapshot(options.personaDir, options.now, options.onStage);
    mkdirSync(join(options.personaDir, ARCHIVE_DIR), { recursive: true, mode: 0o700 });
    renameSync(path, join(options.personaDir, to));
    return { saved: true, file, op: "archive", chars: existing.length, cap: options.cap, version: ABSENT, to };
  } catch {
    return { saved: false, kind: "failed", message: `could not archive ${file}` };
  }
}

/**
 * A removed bot's avatar (k-avatar-1) goes with its file, whoever removed it, so a later bot of the same name does not
 * wear the old face. Best effort: the bot is already gone, so nothing here changes the edit's result. A linked
 * `avatars/` or avatar file is left alone.
 */
function dropAvatar(personaDir: string, bot: string): void {
  try {
    const dir = join(personaDir, AVATARS_DIR);
    if (!lstatSync(dir).isDirectory()) return;
    const path = join(dir, `${bot}.json`);
    if (lstatSync(path).isFile()) unlinkSync(path);
  } catch {
    // No avatar, or one that cannot be removed: the bot's removal has already succeeded.
  }
}

/**
 * A space's file follows its rename (k-spaceid-1): `threads/<from>.md` becomes `threads/<to>.md`, and `from` and `to`
 * are names that passed `threadName`. When the file has no valid `folder:` line, `folder: <from>` is written into it
 * first with `withHeader` (into a new file when there is none), so the work directory, `workspace/<from>/`, stays
 * where it is (`agent/layout.ts`). Each write is a temporary file renamed over its target. A symlinked directory or
 * file, a file that is not plain, or a `threads/<to>.md` that exists throws, and the source keeps its name: the
 * caller calls this last in its transaction, so a throw rolls the rename back.
 */
export function moveThreadFile(personaDir: string, from: string, to: string): void {
  const dir = join(personaDir, THREADS_DIR);
  const source = join(dir, `${from}.md`);
  const target = join(dir, `${to}.md`);
  const dirStat = lstatSync(dir, { throwIfNoEntry: false });
  if (dirStat !== undefined && !dirStat.isDirectory()) throw new Error(`${THREADS_DIR} is not a directory`);
  const stat = lstatSync(source, { throwIfNoEntry: false });
  if (stat !== undefined && !stat.isFile()) throw new Error(`${THREADS_DIR}/${from}.md is not a plain file`);
  if (lstatSync(target, { throwIfNoEntry: false }) !== undefined) throw new Error(`${THREADS_DIR}/${to}.md exists`);
  const atomic = (path: string, content: string): void => {
    const temporary = join(dir, `.${basename(path)}.${randomBytes(4).toString("hex")}.tmp`);
    writeFileSync(temporary, content, { encoding: "utf8", mode: 0o600 });
    renameSync(temporary, path);
  };
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (stat === undefined) {
    atomic(target, withHeader("", "folder", from));
    return;
  }
  if (readThread(personaDir, from)?.folder === undefined) atomic(source, withHeader(readFileSync(source, "utf8"), "folder", from));
  renameSync(source, target);
}

/** Count the hypothetical prompt before loadPersona's truncation, including its headings. */
function loadedCoreChars(personaDir: string, file: string, content: string): number {
  const blocks = PERSONA_FILES.flatMap((name) => {
    const path = join(personaDir, name);
    const raw = name === file ? content : lstatSync(path, { throwIfNoEntry: false }) === undefined ? "" : readFileSync(path, "utf8");
    // Match the persona loader's placeholder and whitespace cleanup without changing that seam.
    const lines: string[] = [];
    for (const line of raw.split(/\r?\n/)) {
      if (line.includes("(fill in)")) continue;
      const trimmed = line.trimEnd();
      if (trimmed === "" && lines[lines.length - 1]?.trim() === "") continue;
      lines.push(trimmed);
    }
    while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    const body = lines.join("\n");
    return body === "" ? [] : [`## ${name.replace(/\.md$/, "")}\n\n${body}`];
  });
  return blocks.join("\n\n").trim().length;
}
