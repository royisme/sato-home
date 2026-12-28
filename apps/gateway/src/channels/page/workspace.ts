// k-webui-artifact-1: the page's read-only view of a space's work directory, for the room's Artifact Dock.
// `GET /api/workspace/files` lists one folder, `/file` previews one UTF-8 text file, `/diff` shows the
// space repository's `git status` and `git diff`, and `/tasks` lists the room's recent tasks. Every answer
// is uncacheable, scrubbed of the owner's keys, and confined to the space's real directory: a path that
// leaves it (`..`, an absolute path, a symlink out) is refused, a secret-like file name is refused, and a
// binary file is refused. Nothing here writes to disk or runs anything but two fixed read-only git commands.
//
// The gateway owns the token, Origin and Host checks, the same as for `/api/tasks/` (`channels/page/gateway.ts`);
// `wiring/channels.ts` builds the door. A test passes a temp run directory and a real in-memory database.

import { execFile } from "node:child_process";
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { scrubSecrets } from "../../agent/memory";
import { personaDirOf } from "../../agent/layout";
import { readThread } from "../../agent/persona";
import type { PageConv } from "./page-files";

/** What the routes read: the run directory, the task table, the conversation checks and the key values to scrub. */
export type WorkspaceDoor = {
  runDir: string;
  database: SqliteDatabase;
  /** The conversations door's own check: `chat` or a known thread key (k-spaceid-1). */
  addressable(conv: string): conv is PageConv;
  /** A space's name (`threads.nameOf`), undefined for `chat`. */
  nameOf(conv: PageConv): string | undefined;
  /** Read per request, so a key added while the gateway runs is scrubbed too. */
  envValues(): readonly string[];
};

const PREFIX = "/api/workspace/";
const LIST_MAX = 200;
const READ_MAX = 64 * 1024;
const BINARY_PROBE = 4 * 1024;
const GIT_TIMEOUT = 5000;
const GIT_BUFFER = 128 * 1024;
const TASKS_MAX = 20;
const NO_STORE = { "cache-control": "no-store" };
const ACTIVE = ["running", "waiting_user", "needs_attention", "queued"];

const plain = (text: string, status: number): Response =>
  new Response(text, { status, headers: { "content-type": "text/plain; charset=utf-8", ...NO_STORE } });
const json = (body: unknown): Response => Response.json(body, { headers: NO_STORE });

/** Whether a path is this module's, so the gateway puts it behind the page's checks. */
export const isWorkspacePath = (pathname: string): boolean => pathname.startsWith(PREFIX);

/** Names whose content is a key or a credential by convention; their files are never shown. */
export function isSecretName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === ".env" || lower.startsWith(".env.") || lower.endsWith(".pem") || lower.endsWith(".key")
    || lower === "id_rsa" || lower === "id_ed25519" || lower.startsWith("credentials") || lower.startsWith("secrets")
    || lower === "keys.json";
}

/**
 * The space's work directory, as `workDirOf` (agent/layout.ts) names it, without making it: a read must not
 * create a folder. `chat` is `<run>/workspace`, a thread `<run>/workspace/<folder or name>`.
 */
function spaceRoot(door: WorkspaceDoor, conv: PageConv): string {
  const name = door.nameOf(conv);
  const folder = name === undefined ? undefined : readThread(personaDirOf(door.runDir), name)?.folder ?? name;
  return folder === undefined ? join(door.runDir, "workspace") : join(door.runDir, "workspace", folder);
}

/** True when `real` is `root` or inside it; both are real paths. */
const inside = (real: string, root: string): boolean => real === root || real.startsWith(root + sep);

type Resolved = { real: string; rel: string } | { refused: Response };

/** A relative path inside the space: no null byte, no absolute path, no `..` segment, and its real path inside the real root. */
function resolveRel(realRoot: string, raw: string): Resolved {
  if (raw.includes("\0") || isAbsolute(raw) || raw.split(/[\\/]/u).includes("..")) {
    return { refused: plain("the path must be relative and stay inside the space", 400) };
  }
  let real: string;
  try {
    real = realpathSync(join(realRoot, raw));
  } catch {
    return { refused: plain("no such path in the space", 404) };
  }
  if (!inside(real, realRoot)) return { refused: plain("the path leaves the space", 403) };
  return { real, rel: relative(realRoot, real).split(sep).join("/") };
}

type Entry = { name: string; path: string; kind: "dir" | "file"; bytes?: number };

function listFiles(realRoot: string, sub: string): Response {
  const resolved = resolveRel(realRoot, sub);
  if ("refused" in resolved) return resolved.refused;
  if (!statSync(resolved.real).isDirectory()) return plain("not a folder", 400);
  const entries: Entry[] = [];
  for (const name of readdirSync(resolved.real)) {
    if (name.startsWith(".") || name === "node_modules") continue;
    const full = join(resolved.real, name);
    let real = full;
    try {
      if (lstatSync(full).isSymbolicLink()) real = realpathSync(full);
      if (!inside(real, realRoot)) continue; // A link out of the space is not shown.
      const stat = statSync(real);
      const path = resolved.rel === "" ? name : `${resolved.rel}/${name}`;
      if (stat.isDirectory()) entries.push({ name, path, kind: "dir" });
      else if (stat.isFile()) entries.push({ name, path, kind: "file", bytes: stat.size });
    } catch {
      // A dangling link or a file that vanished mid-read is not listed.
    }
  }
  entries.sort((a, b) => (a.kind === b.kind ? (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) : a.kind === "dir" ? -1 : 1));
  return json({ rootExists: true, sub: resolved.rel, entries: entries.slice(0, LIST_MAX) });
}

function readFile(realRoot: string, raw: string, envValues: readonly string[]): Response {
  if (raw === "") return plain("path required", 400);
  const resolved = resolveRel(realRoot, raw);
  if ("refused" in resolved) return resolved.refused;
  const name = basename(resolved.real);
  if (isSecretName(basename(raw)) || isSecretName(name)) return plain("this file may hold a secret and is not shown", 403);
  const stat = statSync(resolved.real);
  if (!stat.isFile()) return plain("not a regular file", 400);
  const size = Math.min(stat.size, READ_MAX);
  const bytes = new Uint8Array(size);
  const fd = openSync(resolved.real, "r");
  let read = 0;
  try {
    while (read < size) {
      const got = readSync(fd, bytes, read, size - read, read);
      if (got === 0) break;
      read += got;
    }
  } finally {
    closeSync(fd);
  }
  if (bytes.subarray(0, Math.min(read, BINARY_PROBE)).includes(0)) return plain("binary file", 415);
  const content = new TextDecoder("utf-8").decode(bytes.subarray(0, read));
  return json({ path: resolved.rel, name, bytes: stat.size, truncated: stat.size > READ_MAX, content: scrubSecrets(content, envValues) });
}

type GitOut = { text: string; truncated: boolean };

/** One fixed read-only git command in the space; no external diff, no text conversion, no fsmonitor, no lock. */
function git(cwd: string, args: string[]): Promise<GitOut | undefined> {
  const fixed = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "--no-optional-locks", ...args];
  return new Promise((resolve) => {
    execFile("git", fixed, { cwd, timeout: GIT_TIMEOUT, maxBuffer: GIT_BUFFER, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } },
      (error, stdout) => {
        if (error === null) return resolve({ text: stdout, truncated: false });
        // Output past the buffer is cut, not lost; any other failure is no answer.
        if ((error as { code?: unknown }).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return resolve({ text: String(stdout), truncated: true });
        resolve(undefined);
      });
  });
}

/** At most `READ_MAX` bytes of a text, cut on a byte boundary. */
function capped(text: string): GitOut {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= READ_MAX) return { text, truncated: false };
  return { text: new TextDecoder("utf-8").decode(bytes.subarray(0, READ_MAX)), truncated: true };
}

const NO_DIFF = { available: false, status: "", diff: "", truncated: false };

async function readDiff(realRoot: string, envValues: readonly string[]): Promise<Response> {
  // Only a repository whose top is this space (or inside it) is read: a parent repository would show sibling spaces.
  const top = await git(realRoot, ["rev-parse", "--show-toplevel"]);
  if (top === undefined || top.text.trim() === "") return json(NO_DIFF);
  let realTop: string;
  try {
    realTop = realpathSync(top.text.trim());
  } catch {
    return json(NO_DIFF);
  }
  if (!inside(realTop, realRoot)) return json(NO_DIFF);
  const [status, diff] = await Promise.all([
    git(realRoot, ["status", "--short"]),
    git(realRoot, ["diff", "--no-ext-diff", "--no-textconv", "--no-color"]),
  ]);
  if (status === undefined || diff === undefined) return json(NO_DIFF);
  const s = capped(status.text);
  const d = capped(diff.text);
  return json({
    available: true,
    status: scrubSecrets(s.text, envValues),
    diff: scrubSecrets(d.text, envValues),
    truncated: status.truncated || diff.truncated || s.truncated || d.truncated,
  });
}

type TaskRow = { id: string; state: string; objective: string; executor: string; updated_at: number };

async function readTasks(door: WorkspaceDoor, conv: PageConv, envValues: readonly string[]): Promise<Response> {
  // `ha_tasks` has no updated_at column: the newest of its creation and its last evidence stands for it.
  const marks = ACTIVE.map(() => "?").join(", ");
  const rows = await door.database.all<TaskRow>(
    `SELECT id, state, objective, executor, MAX(created_at, COALESCE(last_evidence_at, 0)) AS updated_at
       FROM ha_tasks WHERE conv = ? OR (? = 'chat' AND conv IS NULL)
      ORDER BY CASE WHEN state IN (${marks}) THEN 0 ELSE 1 END, updated_at DESC, rowid DESC LIMIT ${TASKS_MAX}`,
    conv, conv, ...ACTIVE,
  );
  return json({ tasks: rows.map((row) => ({
    id: row.id, state: row.state, objective: scrubSecrets(row.objective, envValues), executor: row.executor, updatedAt: row.updated_at,
  })) });
}

export async function handleWorkspaceRequest(request: Request, url: URL, door: WorkspaceDoor | undefined): Promise<Response> {
  if (door === undefined) return plain("no workspace door", 404);
  const route = url.pathname.slice(PREFIX.length);
  if (!["files", "file", "diff", "tasks"].includes(route)) return plain("not found", 404);
  if (request.method !== "GET") return plain("method not allowed", 405);
  const conv = url.searchParams.get("conv") ?? "";
  if (!door.addressable(conv)) return plain("unknown conversation", 400);
  const envValues = door.envValues();
  if (route === "tasks") return readTasks(door, conv, envValues);
  const root = spaceRoot(door, conv);
  if (!existsSync(root)) {
    if (route === "files") return json({ rootExists: false, sub: "", entries: [] });
    if (route === "diff") return json(NO_DIFF);
    return plain("the space has no folder yet", 404);
  }
  const realRoot = realpathSync(root);
  if (route === "files") return listFiles(realRoot, url.searchParams.get("sub") ?? "");
  if (route === "file") return readFile(realRoot, url.searchParams.get("path") ?? "", envValues);
  return readDiff(realRoot, envValues);
}
