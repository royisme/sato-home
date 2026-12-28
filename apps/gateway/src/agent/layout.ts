// The run directory's layout (k-rundir-1): the agent's own place is `<run>/home`, and it was
// `<run>/persona`. `migrateLayout` makes that one move, once, at start-up: an older `home/` (a persona
// set no code reads) becomes `home-old/`, `persona/` becomes `home/`, and `<run>/persona` becomes a
// link to `home`, so every old path in the agent's own notes, scripts and history still works. It
// renames and never copies, writes, truncates or deletes a file, and it touches no other entry of the
// run directory. `personaDirOf` gives the directory to read: `persona/` while it is still a real
// directory, `home/` otherwise, so a move that did not happen never leaves the agent without its
// persona. Host code reads `home/` itself and never through the link: `ensurePersona` and
// `editMemory` refuse a linked persona directory (`agent/persona.ts`, `agent/memory-write.ts`).
//
// `workDirOf` (k-rundir-2) gives a conversation's work directory in that tree: `workspace/` for
// `page`, `device`, `telegram` and `self`, `workspace/<folder>/` for a thread (its folder: header or name). It is a default read from
// which conversation called, never a limit: the run directory is still the one allow boundary.
//
// Callers: `wiring/tasks.ts` (`migrateLayout`, `liveTaskDirs`, `moveThreadFolders`, `repointMovedTasks` at start-up, `personaDirOf`), `voice-background.ts` and
// `agent/wait-lines.ts` (`personaDirOf`), `controller/tool-runtime.ts` and `wiring/delivery.ts`
// (`workDirOf`).

import { lstatSync, mkdirSync, readdirSync, renameSync, rmdirSync, symlinkSync } from "node:fs";
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { readThread } from "./persona";
import { TERMINAL_SQL } from "./task-model";
import { join, sep } from "node:path";
import type { Stage } from "../ops/log";

/** The three names this module spells: the live directory, its old name, and the stale one it sets aside. */
const HOME = "home";
const PERSONA = "persona";
const OLD_HOME = "home-old";

/** Where work happens: main's own directory, and the directory that holds each thread's (k-rundir-2). */
const WORKSPACE = "workspace";
const THREADS = "threads";

/** The agent's own directory: `<run>/home`. */
export const homeDirOf = (runDir: string): string => join(runDir, HOME);

/**
 * The directory the persona is read from: `<run>/persona` while `lstat` shows a real directory (a
 * link is not one), else `<run>/home`. It reads; it makes and moves nothing.
 */
export const personaDirOf = (runDir: string): string => {
  const persona = join(runDir, PERSONA);
  return lstatSync(persona, { throwIfNoEntry: false })?.isDirectory() === true ? persona : homeDirOf(runDir);
};

/**
 * A conversation's work directory, made when absent: `<run>/workspace` for `page`, `device`,
 * `telegram` and `self`, `<run>/workspace/<folder>` for a thread (k-space-1). Its file's folder:
 * header, or else its checked name, gives the folder. `name` is the thread's name, which the caller
 * reads from the thread index (`threads.nameOf`, k-spaceid-1), or undefined for a fixed conversation.
 */
export const workDirOf = (runDir: string, name: string | undefined): string => {
  const folder = name === undefined ? undefined : readThread(personaDirOf(runDir), name)?.folder ?? name;
  const dir = folder === undefined ? join(runDir, WORKSPACE) : join(runDir, WORKSPACE, folder);
  mkdirSync(dir, { recursive: true });
  return dir;
};

/**
 * The one move of k-rundir-1, at start-up: `home/` aside as `home-old/`, `persona/` to `home/`, then
 * the link `persona -> home`. It acts only while `persona` is a real directory (absent, a link or a
 * file returns at once, logging nothing), and an existing `home-old/` moves nothing (`layout_conflict`).
 * A throw logs `layout_failed` with the step's number and the error's words and start-up goes on, so a
 * layout this Mac refuses never keeps the gateway down.
 */
export function migrateLayout(runDir: string, onStage: Stage): void {
  const persona = join(runDir, PERSONA);
  const home = homeDirOf(runDir);
  const oldHome = join(runDir, OLD_HOME);
  if (lstatSync(persona, { throwIfNoEntry: false })?.isDirectory() !== true) return;
  if (lstatSync(oldHome, { throwIfNoEntry: false }) !== undefined) {
    onStage("layout_conflict", { reason: "home-old exists" });
    return;
  }
  // One step of the move; its number is the acceptance's, so a failed start says where it stopped.
  const step = (number: number, run: () => void): boolean => {
    try {
      run();
      return true;
    } catch (error) {
      onStage("layout_failed", { step: number, message: error instanceof Error ? error.message : String(error) });
      return false;
    }
  };
  // 2. An older `home/` aside; nothing else is ever written into either directory.
  const stale = lstatSync(home, { throwIfNoEntry: false }) !== undefined;
  if (stale && !step(2, () => renameSync(home, oldHome))) return;
  // 3. The persona to its new name, and 4. the link that keeps its old one valid.
  if (!step(3, () => renameSync(persona, home))) return;
  if (!step(4, () => symlinkSync(HOME, persona))) return;
  onStage("layout_moved", stale ? { home: HOME, oldHome: OLD_HOME } : { home: HOME });
}

/** Live tasks' real working paths, including queued tasks not yet launched (k-space-1). */
export async function liveTaskDirs(database: SqliteDatabase): Promise<string[]> {
  const rows = await database.all<{ dir: string | null }>(`
    SELECT COALESCE(worktree_path, (
      SELECT json_extract(payload, '$.cwd') FROM ha_task_events
      WHERE task = ha_tasks.id AND kind = 'created' ORDER BY seq LIMIT 1
    )) AS dir FROM ha_tasks WHERE state NOT IN (${TERMINAL_SQL})
  `);
  return rows.flatMap(({ dir }) => dir === null ? [] : [dir]);
}

/** Move only real thread directories once; conflicts and failures leave the source intact (k-space-1). */
export function moveThreadFolders(runDir: string, onStage: Stage, inUse: (dir: string) => boolean): void {
  const threads = join(runDir, THREADS);
  try {
    if (lstatSync(threads, { throwIfNoEntry: false })?.isDirectory() !== true) return;
    for (const name of readdirSync(threads)) {
      try {
        const source = join(threads, name);
        if (lstatSync(source)?.isDirectory() !== true) continue;
        const target = join(runDir, WORKSPACE, name);
        if (lstatSync(target, { throwIfNoEntry: false }) !== undefined) {
          onStage("thread_folder_kept", { name, reason: "exists" });
          continue;
        }
        if (inUse(source)) {
          onStage("thread_folder_kept", { name, reason: "in_use" });
          continue;
        }
        mkdirSync(join(runDir, WORKSPACE), { recursive: true });
        renameSync(source, target);
        onStage("thread_folder_moved", { name });
      } catch (error) {
        onStage("thread_folder_failed", { name, message: error instanceof Error ? error.message : String(error) });
      }
    }
    if (readdirSync(threads).length === 0) rmdirSync(threads);
  } catch (error) {
    onStage("thread_folder_failed", { name: THREADS, message: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * A task row that names a thread folder k-space-1 moved names the moved folder, so its files are
 * found again (d-taskpaths-1). Only a row whose old path is gone and whose new one is a directory changes.
 */
export async function repointMovedTasks(database: SqliteDatabase, runDir: string, onStage: Stage): Promise<void> {
  try {
    // The prefix is compared in code, not with SQL's LIKE: a thread name may hold `_` or `%`.
    const prefix = join(runDir, THREADS) + sep;
    const rows = await database.all<{ id: string; worktree_path: string }>(
      "SELECT id, worktree_path FROM ha_tasks WHERE worktree_path IS NOT NULL",
    );
    let count = 0;
    for (const { id, worktree_path: old } of rows) {
      if (!old.startsWith(prefix)) continue;
      const target = join(runDir, WORKSPACE, old.slice(prefix.length));
      if (lstatSync(old, { throwIfNoEntry: false }) !== undefined) continue;
      if (lstatSync(target, { throwIfNoEntry: false })?.isDirectory() !== true) continue;
      count += await database.runCounted(
        "UPDATE ha_tasks SET worktree_path = ? WHERE id = ? AND worktree_path = ?",
        target,
        id,
        old,
      );
    }
    if (count > 0) onStage("task_paths_repointed", { count });
  } catch (error) {
    onStage("task_paths_failed", { message: error instanceof Error ? error.message : String(error) });
  }
}
