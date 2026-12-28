// Memory snapshots, retention and the owner's restore. Symlinks are never followed. A bot's avatar
// (`avatars/<name>.json`, k-avatar-1) is copied and restored with the rest, but it is the owner's picture, so
// it never enters the `files` the dream's model reads.

import {
  copyFileSync,
  type Dirent,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, sep } from "node:path";
import { SNAPSHOT_FILES } from "./dream-policy";
import type { Stage } from "./memory";
import { BOTS_DIR, THREADS_DIR } from "./persona";

/** A snapshot is kept this long, then the nightly run prunes it. */
export const SNAPSHOT_KEEP_DAYS = 30;

/** The bots' avatar files under the persona directory; `channels/page/bot-avatars.ts` writes them, and this layer may not import it. */
export const AVATARS_DIR = "avatars";

const DAY_MS = 24 * 60 * 60 * 1000;

const pad = (value: number) => `${value}`.padStart(2, "0");

/** `lstat` as a value: `undefined` when the path is not there. */
const lstatOrUndefined = (path: string) => {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
};

/** `<personaDir>/..`: the snapshots and the staging directory live beside the persona. */
const beside = (personaDir: string) => dirname(personaDir);

const snapshotsDir = (personaDir: string) => join(beside(personaDir), "persona-snapshots");

/** `20261105-031200`, the local name of one snapshot directory. */
export function snapshotName(now: number): string {
  const at = new Date(now);
  return `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}`;
}

const SNAPSHOT_NAME = /^\d{8}-\d{6}$/;

/** What one snapshot holds: the files it copied and, per file, the mtime the apply step checks. */
type SnapshotState = {
  snapshot: string;
  /** The snapshot directory: the rollback source. */
  dir: string;
  files: Record<string, string>;
  mtimes: Record<string, number>;
};

/**
 * Copy the core files, `memory/`, `threads/` and `bots/` into a fresh snapshot directory and keep each file's
 * contents and mtime, which are what `propose` sees and what the apply step re-checks. `avatars/` is copied
 * but not kept in either map: one file is up to 2 MB of base64, which must not reach a prompt. A symlink is
 * skipped, never followed: a copy that followed one would write outside the persona directory.
 */
export function snapshotPersona(
  personaDir: string,
  now: number,
  onStage: Stage,
): SnapshotState {
  const snapshot = snapshotName(now);
  const target = join(snapshotsDir(personaDir), snapshot);
  mkdirSync(target, { recursive: true, mode: 0o700 });
  const files: Record<string, string> = {};
  const mtimes: Record<string, number> = {};
  const take = (name: string, path: string, to: string) => {
    const stat = lstatOrUndefined(path);
    if (stat === undefined) return;
    if (stat.isSymbolicLink()) {
      onStage("dream_symlink_skipped", { name });
      return;
    }
    if (!stat.isFile()) return;
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch {
      onStage("dream_unreadable", { name });
      return;
    }
    files[name] = text;
    mtimes[name] = stat.mtimeMs;
    writeFileSync(to, text, { encoding: "utf8", mode: 0o600 });
  };
  for (const name of SNAPSHOT_FILES) take(name, join(personaDir, name), join(target, name));
  // `memory/`, `threads/` and `bots/` hold the persona's own Markdown, one file per note, per thread
  // (k-threadtext-1) or per bot (k-bot-1): each is copied the same way, and a linked directory is skipped whole.
  const copyDir = (dir: string) => {
    const from = join(personaDir, dir);
    const dirStat = lstatOrUndefined(from);
    if (dirStat?.isSymbolicLink() === true) {
      onStage("dream_symlink_skipped", { name: dir });
      return;
    }
    if (dirStat?.isDirectory() !== true) return;
    mkdirSync(join(target, dir), { recursive: true, mode: 0o700 });
    let entries: Dirent[];
    try {
      entries = readdirSync(from, { withFileTypes: true, encoding: "utf8" });
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      take(`${dir}/${entry.name}`, join(from, entry.name), join(target, dir, entry.name));
    }
  };
  copyDir("memory");
  copyDir(THREADS_DIR);
  copyDir(BOTS_DIR);
  copyAvatars(join(personaDir, AVATARS_DIR), join(target, AVATARS_DIR), onStage);
  return { snapshot, dir: target, files, mtimes };
}

/** Copy each plain `avatars/*.json` as bytes; a linked directory or file is named in the log and skipped. */
function copyAvatars(from: string, to: string, onStage: Stage): void {
  const stat = lstatOrUndefined(from);
  if (stat?.isSymbolicLink() === true) {
    onStage("dream_symlink_skipped", { name: AVATARS_DIR });
    return;
  }
  if (stat?.isDirectory() !== true) return;
  mkdirSync(to, { recursive: true, mode: 0o700 });
  let entries: Dirent[];
  try {
    entries = readdirSync(from, { withFileTypes: true, encoding: "utf8" });
  } catch {
    onStage("dream_unreadable", { name: AVATARS_DIR });
    return;
  }
  for (const entry of entries) {
    if (!entry.name.endsWith(".json")) continue;
    const name = `${AVATARS_DIR}/${entry.name}`;
    if (entry.isSymbolicLink()) {
      onStage("dream_symlink_skipped", { name });
      continue;
    }
    if (!entry.isFile()) continue;
    let bytes: Buffer;
    try {
      bytes = readFileSync(join(from, entry.name));
    } catch {
      onStage("dream_unreadable", { name });
      continue;
    }
    writeFileSync(join(to, entry.name), bytes, { mode: 0o600 });
  }
}

/** Drop snapshots older than the keep window; a symlinked directory is left alone, not followed. */
export function pruneSnapshots(personaDir: string, now: number, onStage: Stage = () => {}): string[] {
  const root = snapshotsDir(personaDir);
  const rootStat = lstatOrUndefined(root);
  if (rootStat === undefined || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return [];
  const cut = now - SNAPSHOT_KEEP_DAYS * DAY_MS;
  const removed: string[] = [];
  for (const name of listSnapshots(personaDir)) {
    const path = join(root, name);
    const stat = statSync(path, { throwIfNoEntry: false });
    if (stat === undefined || stat.mtimeMs >= cut) continue;
    try {
      rmSync(path, { recursive: true, force: true });
      removed.push(name);
    } catch {
      onStage("dream_prune_failed", { name });
    }
  }
  return removed;
}

/** The snapshot directories, newest first: what `restoreSnapshot` accepts. */
export function listSnapshots(personaDir: string): string[] {
  const root = snapshotsDir(personaDir);
  const rootStat = lstatOrUndefined(root);
  if (rootStat === undefined || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return [];
  let entries: Dirent[];
  try {
    entries = readdirSync(root, { withFileTypes: true, encoding: "utf8" });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory() && SNAPSHOT_NAME.test(entry.name))
    .map((entry) => entry.name)
    .sort()
    .reverse();
}

/** One restored file, as the owner sees it: its name and the snapshot it came from. */
export type RestoreResult = { snapshot: string; restored: string[] };

/**
 * Put a snapshot back, for the owner ("the dream changed my mind about USER.md"): each file it holds
 * is copied over the persona's, after the same symlink refusals as an apply. The current files are
 * not snapshotted first, so the caller should take one before restoring if it matters.
 */
export function restoreSnapshot(personaDir: string, name: string): RestoreResult {
  if (!SNAPSHOT_NAME.test(name)) throw new Error(`not a snapshot name: ${name}`);
  const root = snapshotsDir(personaDir);
  const source = join(root, name);
  const sourceStat = lstatOrUndefined(source);
  if (sourceStat === undefined) throw new Error(`no snapshot named ${name}`);
  if (sourceStat.isSymbolicLink() || !sourceStat.isDirectory()) {
    throw new Error(`${name} is not a snapshot directory`);
  }
  const restored: string[] = [];
  const copy = (relative: string) => {
    const from = join(source, relative);
    const stat = lstatOrUndefined(from);
    if (stat === undefined) return;
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      for (const entry of readdirSync(from, { withFileTypes: true, encoding: "utf8" })) {
        copy(join(relative, entry.name));
      }
      return;
    }
    if (!stat.isFile()) return;
    // A linked directory on the way would take the write outside the persona, so each one is checked first.
    const parents = relative.split(sep).slice(0, -1);
    parents.forEach((_, index) => {
      const parent = join(...parents.slice(0, index + 1));
      if (lstatOrUndefined(join(personaDir, parent))?.isSymbolicLink() === true) {
        throw new Error(`${parent} is a symlink, so the snapshot is not restored through it`);
      }
    });
    const to = join(personaDir, relative);
    const target = lstatOrUndefined(to);
    if (target?.isSymbolicLink() === true) {
      throw new Error(`${relative} is a symlink, so the snapshot is not restored over it`);
    }
    mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
    copyFileSync(from, to);
    restored.push(relative);
  };
  if (lstatOrUndefined(personaDir)?.isSymbolicLink() === true) {
    throw new Error("the persona directory is a symlink");
  }
  copy("");
  return { snapshot: name, restored: restored.sort() };
}
