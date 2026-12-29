// The files an executor names for the owner's phone (s-tg-9, docs/telegram-design.md "Files").
// The executor ends its final message with `FILE: <path>` lines (`DELIVERABLE_NOTE` is the sentence
// both briefs carry); the voice model never names a file and has no file tool. Hermes lets a reply
// name any path and allows what is not denied; here the default is inverted: only a regular file
// inside the task's own directory, after symlinks are resolved, that passes the denylist, the size
// caps and the secret scan. Nothing is sent or stored: the named files go into the task-end event
// of the controller's turn (`coordinator/delivery.ts`), and the controller sends one with
// `telegram_send_file`.
//
// Callers: `executor/brief.ts` (the note), `agent/task-completion.ts` and
// `channels/telegram/telegram-cards.ts` (`splitFileLines`, so a FILE line is never spoken or shown),
// `channels/telegram/telegram-tools.ts` (`checkDeliverable`), `channels/device/device-tools.ts`
// (`checkSafePath`) and `coordinator/delivery.ts` (`namedFiles`).

import { realpathSync, readFileSync, statSync } from "node:fs";
import { basename, extname, isAbsolute, join, relative, sep } from "node:path";
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { scanSecrets } from "./memory";

export const DELIVERABLE_NOTE =
  "If you made a file the owner may want (a report, an image, a document), end your final message with one line per file: `FILE: <path relative to the working directory>`, at most 5. The agent that talks with the owner sees these lines and decides which files to send. Never list secrets, keys or .env files.";

/** The most files sent for one task; the rest are listed as not sent. */
export const MAX_FILES = 5;

const MB = 1024 * 1024;
/** The Bot API upload cap is 50 MB (hermes adapter.py:495); we stop at 20. */
const MAX_BYTES = 20 * MB;
const MAX_PHOTO_BYTES = 10 * MB;

const TEXT_EXTENSIONS = new Set([
  ".txt", ".md", ".csv", ".json", ".yaml", ".yml", ".toml", ".log", ".html", ".css", ".js", ".ts",
  ".py", ".sh", ".xml", ".svg",
]);
const PHOTO_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const PRIVATE_FOLDERS = new Set([".git", ".ssh", "node_modules"]);

/** Whether a path names a credential-like file or sits in a private folder; the one rule for leaving the home. */
export function isSecretPath(path: string): boolean {
  const segments = path.split(/[\\/]/u).filter(Boolean);
  if (segments.some((segment) => PRIVATE_FOLDERS.has(segment.toLowerCase()))) return true;
  const name = (segments.at(-1) ?? "").toLowerCase();
  if (name.startsWith(".env") || name.endsWith(".pem") || name.endsWith(".key") || name === ".npmrc" || name === "keys.json") return true;
  if (name.startsWith("id_") && (!name.slice(3).includes(".") || name.endsWith(".pub"))) return true;
  return name === "credentials" || name.startsWith("credentials.") || name === "secrets" || name.startsWith("secrets.");
}

const FILE_LINE = /^FILE:\s*(\S.*)$/;

/**
 * The text without its `FILE:` lines and the paths those lines named, in order. A text with no such
 * line comes back unchanged. Pure: no deps.
 */
export function splitFileLines(text: string): { text: string; paths: string[] } {
  const paths: string[] = [];
  const kept: string[] = [];
  for (const line of text.split("\n")) {
    const match = FILE_LINE.exec(line);
    if (match === null) kept.push(line);
    else paths.push(match[1]!.trim());
  }
  return paths.length === 0 ? { text, paths } : { text: kept.join("\n").trimEnd(), paths };
}

export type Deliverable = { path: string; name: string; sizeBytes: number; as: "photo" | "document" };

/** A regular file inside `root` after symlink resolution. */
export type SafePath = { path: string; real: string; realRoot: string; name: string; sizeBytes: number };

/**
 * Resolves `path` under `root` and checks that it exists, stays inside the real root and is a
 * regular file. A path outside the root is refused with the name the caller gives its root:
 * `place`, so the refusal names the caller's root and not another tool's.
 */
export function checkSafePath(root: string, path: string, place: string): SafePath | { refused: string } {
  if (isAbsolute(path)) return { refused: "absolute path" };
  let real: string;
  try {
    real = realpathSync(join(root, path));
  } catch {
    return { refused: "not found" };
  }
  const realRoot = realpathSync(root);
  if (!real.startsWith(realRoot + sep)) return { refused: `outside ${place}` };
  const stat = statSync(real);
  if (!stat.isFile()) return { refused: "not a regular file" };
  return { path, real, realRoot, name: basename(path), sizeBytes: stat.size };
}

/**
 * Whether `path` (relative to the task directory `root`) may go to the phone, checked in the
 * design's order. A refusal says why in a few words; the file is read only for the secret scan of
 * a small text file, and only after every other check passed.
 */
export function checkDeliverable(root: string, path: string): Deliverable | { refused: string } {
  const checked = checkSafePath(root, path, "the task directory");
  if ("refused" in checked) return checked;
  const { real, realRoot, name, sizeBytes } = checked;
  // The real path, not the given one, so a harmless-looking link to `.env` is still refused.
  if (isSecretPath(path) || isSecretPath(relative(realRoot, real))) return { refused: "secret-looking name" };
  if (sizeBytes > MAX_BYTES) return { refused: "over 20 MB" };
  const extension = extname(real).toLowerCase();
  // A text may be the whole 20 MB (a downloaded book); it is scanned in full all the same.
  if (TEXT_EXTENSIONS.has(extension)) {
    const pattern = scanSecrets(readFileSync(real, "utf8"));
    if (pattern !== undefined) return { refused: `looks like it holds a secret (${pattern})` };
  }
  const as = PHOTO_EXTENSIONS.has(extension) && sizeBytes <= MAX_PHOTO_BYTES ? "photo" : "document";
  return { path, name, sizeBytes, as };
}

/** A file the executor named: its checked path with its size, or why it cannot be sent. */
export type NamedFile = { path: string; bytes: number } | { path: string; refused: string };

/**
 * The files a task's newest `result` event names, in order, each checked against the task's own
 * directory; paths past `MAX_FILES` are named as over the cap. Nothing is sent or stored: the list
 * goes into the task-end event of the controller's turn, which sends what it chooses.
 */
export async function namedFiles(database: SqliteDatabase, taskId: string): Promise<NamedFile[]> {
  const task = await database.get<{ worktree_path: string | null }>(
    "SELECT worktree_path FROM ha_tasks WHERE id = ?",
    taskId,
  );
  const event = await database.get<{ payload: string }>(
    "SELECT payload FROM ha_task_events WHERE task = ? AND kind = 'result' ORDER BY seq DESC LIMIT 1",
    taskId,
  );
  if (task === undefined || event === undefined || task.worktree_path === null) return [];
  const root = task.worktree_path;
  const named: NamedFile[] = [];
  for (const [index, path] of splitFileLines((JSON.parse(event.payload) as { text: string }).text).paths.entries()) {
    if (index >= MAX_FILES) {
      named.push({ path, refused: `more than ${MAX_FILES}` });
      continue;
    }
    const checked = checkDeliverable(root, path);
    named.push("refused" in checked ? { path, refused: checked.refused } : { path: checked.path, bytes: checked.sizeBytes });
  }
  return named;
}
