// The agent's library use (k-libuse-1): one row in `ha_library_use` per read, write, run or removal of a
// file of the agent's own library, and the facts read back from those rows. The library is the files under
// the run directory in six areas: `skill-lib/` (skills, and `skill-lib/tool-notes/`), `features/`,
// `home/memory/` with `home/*.md`, `workspace/tools/` and `workspace/notes/`. A row comes only from a
// tool call that names a path (read, write, edit, run_feature, the memory tools); a shell command is never
// parsed. Recording never fails its caller (E3), and every listing is sorted by path, never by a count.
// The host reports these facts; it decides nothing from them.
//
// Callers: agent/task-round.ts, controller/brain-tools.ts, agent/memory-tools.ts, and agent/skill-review.ts
// (recording); agent/memory-tools.ts (`library_facts`); ops/dream-turn.ts (the
// `[library]` block); wiring/controller.ts (the recorder and the one-time backfill).

import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { listSnapshots } from "./dream-persona";
import { capOf } from "./dream-policy";
import { homeDirOf } from "./layout";

export type LibraryOp = "read" | "write" | "run" | "remove";
/** One row: `path` is relative to the run directory; `by` is task:<id>, turn:<conv>#<seq>, review:<task id> or host:seed. */
export type LibraryUse = { at: number; path: string; op: LibraryOp; by: string };
export const LIBRARY_AREAS = ["skills", "tool-notes", "features", "memory", "workspace-tools", "workspace-notes"] as const;
export type LibraryArea = (typeof LIBRARY_AREAS)[number];

const DAY_MS = 86_400_000;
export const FACTS_ROW_CAP = 120;
export const DREAM_BLOCK_CAP = 2000;
export const REVIEW_BLOCK_CAP = 1200;
/** A file whose mtime is this much later than its last recorded write changed outside the records. */
const MTIME_SLACK_MS = 2000;
/** Lines of OPEN.md and MEMORY.md still the same as in a snapshot this old are reported. */
const UNCHANGED_DAYS = 14;
const WALK_CAP = 5000;
/** The writer of seed rows recorded before r-skillseed-2 removed the seed; G0 still leaves those rows out. */
const SEED_BY = "host:seed";

/** The area of a path relative to the run directory, or undefined outside the library (a `.git` too). */
export function areaOf(rel: string): LibraryArea | undefined {
  if (rel.split("/").some((part) => part === ".git" || part === "..")) return undefined;
  if (rel.startsWith("skill-lib/tool-notes/")) return "tool-notes";
  if (rel.startsWith("skill-lib/")) return "skills";
  if (rel.startsWith("features/")) return "features";
  if (rel.startsWith("home/memory/") || /^home\/[^/]+\.md$/.test(rel)) return "memory";
  if (rel.startsWith("workspace/tools/")) return "workspace-tools";
  if (rel.startsWith("workspace/notes/")) return "workspace-notes";
  return undefined;
}

/** What a row is counted under: a feature folder as one entry (`features/<name>`), any other file by itself. */
export const entryOf = (rel: string): string => {
  const parts = rel.split("/");
  return parts[0] === "features" && parts.length > 2 ? parts.slice(0, 2).join("/") : rel;
};

const realOrSelf = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/**
 * The library path a tool call named, relative to the run directory, or undefined outside the library.
 * `cwd` is where a relative path starts. The old `persona/` link names `home/` (agent/layout.ts).
 */
export function trackedPath(runDir: string, cwd: string, path: string): string | undefined {
  const absolute = resolve(cwd, path);
  for (const base of new Set([runDir, realOrSelf(runDir)])) {
    let rel = relative(base, absolute);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) continue;
    rel = rel.split(sep).join("/");
    if (rel.startsWith("persona/")) rel = `home/${rel.slice("persona/".length)}`;
    if (areaOf(rel) !== undefined) return rel;
  }
  return undefined;
}

const READ_TOOLS = new Set(["read", "Read"]);
const WRITE_TOOLS = new Set(["write", "edit", "Write", "Edit", "MultiEdit"]);

/**
 * The library use one executor event shows: pi's read/write/edit (`input.path`), Claude's Read/Write/Edit
 * (`input.file_path`), and a `run_feature` host call (`features/<name>`). Bash is never read.
 */
export function useOfEvent(runDir: string, cwd: string, event: { type?: string; tool?: string; input?: unknown }): { path: string; op: LibraryOp } | undefined {
  const input = (event.input ?? {}) as Record<string, unknown>;
  if (event.type === "host_call" && event.tool === "run_feature") {
    const name = typeof input.name === "string" ? input.name : "";
    return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name) ? { path: `features/${name}`, op: "run" } : undefined;
  }
  if (event.type !== "tool_use" || event.tool === undefined) return undefined;
  const op = READ_TOOLS.has(event.tool) ? "read" : WRITE_TOOLS.has(event.tool) ? "write" : undefined;
  const named = typeof input.path === "string" ? input.path : typeof input.file_path === "string" ? input.file_path : undefined;
  if (op === undefined || named === undefined) return undefined;
  const path = trackedPath(runDir, cwd, named);
  return path === undefined ? undefined : { path, op };
}

/** One row; a failure is swallowed, because an observation never fails its caller (E3). */
export async function recordLibraryUse(database: SqliteDatabase, use: LibraryUse): Promise<void> {
  try {
    await database.run("INSERT INTO ha_library_use (at, path, op, by) VALUES (?, ?, ?, ?)", use.at, use.path, use.op, use.by);
  } catch {
    // E3: the record is lost, the call it observes goes on.
  }
}

/**
 * The one-time backfill from the task log: every `tool_use` and `run_feature` row of `ha_task_events`
 * that names a library path becomes a row `by task:<id>` at the event's time. It runs only while
 * `ha_library_use` is empty, in one transaction, so a second start adds nothing. Returns the rows added;
 * a failure returns 0 and a stage line, and start-up goes on (E3).
 */
export async function backfillLibraryUse(database: SqliteDatabase, runDir: string, onStage?: (stage: string, fields?: Record<string, unknown>) => void): Promise<number> {
  try {
    return await database.transaction(async (tx) => {
      if (await tx.get("SELECT 1 FROM ha_library_use LIMIT 1") !== undefined) return 0;
      const rows = await tx.all<{ task: string; payload: string; created_at: number; worktree_path: string | null }>(
        `SELECT e.task, e.payload, e.created_at, t.worktree_path FROM ha_task_events e LEFT JOIN ha_tasks t ON t.id = e.task
          WHERE e.kind IN ('tool_use', 'host_call') ORDER BY e.created_at, e.task, e.seq`,
      );
      let added = 0;
      for (const row of rows) {
        let event: { type?: string; tool?: string; input?: unknown };
        try {
          event = JSON.parse(row.payload) as typeof event;
        } catch {
          continue;
        }
        const use = useOfEvent(runDir, row.worktree_path ?? runDir, event);
        if (use === undefined) continue;
        await tx.run("INSERT INTO ha_library_use (at, path, op, by) VALUES (?, ?, ?, ?)", row.created_at, use.path, use.op, `task:${row.task}`);
        added += 1;
      }
      if (added > 0) onStage?.("library_backfill", { rows: added });
      return added;
    });
  } catch (error) {
    onStage?.("library_backfill_failed", { message: error instanceof Error ? error.message : String(error) });
    return 0;
  }
}

/** One library file on disk (a feature folder as one entry), with its newest mtime. */
export type DiskEntry = { key: string; area: LibraryArea; mtime: number; chars?: number };

/** The library on disk, sorted by path: links are never followed, at most 5000 files are walked. */
export function libraryOnDisk(runDir: string): DiskEntry[] {
  const found = new Map<string, DiskEntry>();
  let walked = 0;
  const walk = (dir: string, rel: string, depth: number, onlyMd: boolean, recurse: boolean) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (walked >= WALK_CAP || entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
      const path = join(dir, entry.name);
      const childRel = `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (recurse && depth < 8 && entry.name !== "node_modules") walk(path, childRel, depth + 1, onlyMd, recurse);
        continue;
      }
      if (!entry.isFile() || (onlyMd && !entry.name.endsWith(".md"))) continue;
      const area = areaOf(childRel);
      if (area === undefined) continue;
      walked += 1;
      const mtime = lstatSync(path).mtimeMs;
      const key = entryOf(childRel);
      const prior = found.get(key);
      found.set(key, { key, area, mtime: Math.max(mtime, prior?.mtime ?? 0) });
    }
  };
  walk(join(runDir, "skill-lib"), "skill-lib", 0, false, true);
  walk(join(runDir, "features"), "features", 0, false, true);
  walk(homeDirOf(runDir), "home", 0, true, false);
  walk(join(homeDirOf(runDir), "memory"), "home/memory", 0, false, true);
  walk(join(runDir, "workspace", "tools"), "workspace/tools", 0, false, true);
  walk(join(runDir, "workspace", "notes"), "workspace/notes", 0, false, true);
  return [...found.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

type Row = LibraryUse & { state: string | null };
/** The facts of one entry: counts in the window, the last read and write of all time. */
export type EntryFacts = {
  key: string;
  area: LibraryArea;
  reads: number;
  readTasks: number;
  writes: number;
  runs: number;
  outcomes: { completed: number; failed: number; cancelled: number };
  lastRead?: number;
  lastWrite?: { at: number; by: string };
  changedOutside: "yes" | "no" | "-";
};

const usesOf = (database: SqliteDatabase): Promise<Row[]> => database.all<Row>(
  `SELECT u.at, u.path, u.op, u.by, t.state FROM ha_library_use u
     LEFT JOIN ha_tasks t ON u.by = 'task:' || t.id ORDER BY u.at, u.id`,
);

/** Every entry's facts over the last `days`, sorted by path; task outcomes come live from `ha_tasks.state`. */
export async function entryFacts(database: SqliteDatabase, runDir: string, days: number, now: number): Promise<EntryFacts[]> {
  const since = now - days * DAY_MS;
  const disk = new Map(libraryOnDisk(runDir).map((entry) => [entry.key, entry]));
  const rows = await usesOf(database);
  const facts = new Map<string, EntryFacts & { tasks: Map<string, string | null> }>();
  const factOf = (key: string, area: LibraryArea) => {
    let fact = facts.get(key);
    if (fact === undefined) {
      fact = { key, area, reads: 0, readTasks: 0, writes: 0, runs: 0, outcomes: { completed: 0, failed: 0, cancelled: 0 }, changedOutside: "-", tasks: new Map() };
      facts.set(key, fact);
    }
    return fact;
  };
  for (const entry of disk.values()) factOf(entry.key, entry.area);
  for (const row of rows) {
    const area = areaOf(row.path);
    if (area === undefined) continue;
    const fact = factOf(entryOf(row.path), area);
    // Rows come oldest first, but a feature folder joins several files: only a later row moves its last read or write.
    if ((row.op === "read" || row.op === "run") && row.at >= (fact.lastRead ?? -Infinity)) fact.lastRead = row.at;
    if ((row.op === "write" || row.op === "remove") && row.at >= (fact.lastWrite?.at ?? -Infinity)) fact.lastWrite = { at: row.at, by: row.by };
    if (row.at < since) continue;
    if (row.op === "read") fact.reads += 1;
    else if (row.op === "run") fact.runs += 1;
    else fact.writes += 1;
    if ((row.op === "read" || row.op === "run") && row.by.startsWith("task:")) fact.tasks.set(row.by, row.state);
  }
  return [...facts.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)).map(({ tasks, ...fact }) => {
    const readers = [...tasks.values()];
    const onDisk = disk.get(fact.key);
    const changedOutside = fact.lastWrite === undefined || onDisk === undefined ? "-"
      : onDisk.mtime > fact.lastWrite.at + MTIME_SLACK_MS ? "yes" : "no";
    return {
      ...fact,
      readTasks: readers.length,
      outcomes: {
        completed: readers.filter((state) => state === "completed").length,
        failed: readers.filter((state) => state === "failed").length,
        cancelled: readers.filter((state) => state === "cancelled").length,
      },
      changedOutside,
    };
  });
}

/**
 * G0's count: entries with a write not by `host:seed` that a later read or run by another task or turn
 * used. Over all recorded time.
 */
export async function reuseCount(database: SqliteDatabase): Promise<number> {
  const byEntry = new Map<string, Row[]>();
  for (const row of await usesOf(database)) {
    const key = entryOf(row.path);
    byEntry.set(key, [...(byEntry.get(key) ?? []), row]);
  }
  let reused = 0;
  for (const rows of byEntry.values()) {
    // usesOf orders by at, then id, so rows of one millisecond keep their insert order.
    const sorted = rows;
    const hit = sorted.some((write, index) => write.op === "write" && write.by !== SEED_BY
      && sorted.slice(index + 1).some((later) => (later.op === "read" || later.op === "run") && later.by !== write.by));
    if (hit) reused += 1;
  }
  return reused;
}

/** `2026-12-26 09:30` in the owner's zone. */
export function stamp(at: number, timeZone: string): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(at)).map((part) => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

/** What `library_facts` returns (K5); the registered description and its test share this text. */
export const LIBRARY_FACTS_DESCRIPTION =
  `Returns a table of the files of your library (skill-lib/, features/, home/memory/, home/*.md, workspace/tools/, workspace/notes/), one row per file and one per feature folder, sorted by path, with the columns path | reads (tasks) | writes | runs | completed/failed/cancelled | last read | last write (by) | changed outside. Counts cover the last days (default 30, maximum 365) and come from the read, write and edit calls of tasks, of your turns and of skill reviews, run_feature calls and memory tool calls; shell commands are not counted. reads (tasks) is the read count and, in brackets, how many tasks read it; completed/failed/cancelled counts those tasks by their state now. last read and last write are of all recorded time; by is task:<id>, turn:<conversation>#<line>, review:<task id> or host:seed. changed outside is yes when the file changed on disk after its last recorded write, no when it did not, and - when no write is recorded. area narrows to one area; path to one file or folder, relative to the run directory. At most ${FACTS_ROW_CAP} rows, then a line saying how many were left out.`;

export type FactsArgs = { area?: LibraryArea | "all"; path?: string; days?: number };

/** The `library_facts` table. */
export async function libraryFacts(database: SqliteDatabase, runDir: string, args: FactsArgs, now: number, timeZone: string): Promise<string> {
  const days = args.days ?? 30;
  const prefix = args.path?.trim().replace(/^\.\//, "").replace(/\/+$/, "");
  const rows = (await entryFacts(database, runDir, days, now)).filter((fact) =>
    (args.area === undefined || args.area === "all" || fact.area === args.area)
    && (prefix === undefined || prefix === "" || fact.key === prefix || fact.key.startsWith(`${prefix}/`)));
  if (rows.length === 0) return `No library file matches (last ${days} days).`;
  const lines = rows.slice(0, FACTS_ROW_CAP).map((fact) => [
    fact.key, `${fact.reads} (${fact.readTasks})`, fact.writes, fact.runs,
    `${fact.outcomes.completed}/${fact.outcomes.failed}/${fact.outcomes.cancelled}`,
    fact.lastRead === undefined ? "-" : stamp(fact.lastRead, timeZone),
    fact.lastWrite === undefined ? "-" : `${stamp(fact.lastWrite.at, timeZone)} (${fact.lastWrite.by})`,
    fact.changedOutside,
  ].join(" | "));
  const left = rows.length - lines.length;
  return [
    `Library use, last ${days} days, ${rows.length} entries:`,
    "path | reads (tasks) | writes | runs | completed/failed/cancelled | last read | last write (by) | changed outside",
    ...lines,
    ...(left > 0 ? [`${left} more rows left out; give area or path to see them.`] : []),
  ].join("\n");
}

/** Keep whole lines up to `cap` characters; a cut ends with `N more; library_facts lists them`. */
export function capLines(lines: readonly string[], cap: number): string {
  const kept: string[] = [];
  let used = 0;
  for (const [index, line] of lines.entries()) {
    const tail = `${lines.length - index} more; library_facts lists them`;
    const fits = used + line.length + 1 <= cap;
    const roomForTail = index === lines.length - 1 || used + line.length + 1 + tail.length + 1 <= cap;
    if (!fits || !roomForTail) return [...kept, tail].join("\n");
    kept.push(line);
    used += line.length + 1;
  }
  return kept.join("\n");
}

/**
 * The skill review's block: each library file the task read or ran, with how many tasks read it, their
 * outcomes now and the last write. Empty when the task read none. At most 1200 characters.
 */
export async function reviewLibraryBlock(database: SqliteDatabase, runDir: string, taskId: string, now: number, timeZone: string): Promise<string> {
  const read = new Set((await database.all<{ path: string }>(
    "SELECT DISTINCT path FROM ha_library_use WHERE by = ? AND op IN ('read', 'run')", `task:${taskId}`,
  )).map((row) => entryOf(row.path)));
  if (read.size === 0) return "";
  const facts = (await entryFacts(database, runDir, 365, now)).filter((fact) => read.has(fact.key));
  return capLines([
    "Files of the library this task read (the host's records over 365 days; shell reads are not counted):",
    ...facts.map((fact) => `- ${fact.key}: read by ${fact.readTasks} tasks (${fact.outcomes.completed} completed, ${fact.outcomes.failed} failed, ${fact.outcomes.cancelled} cancelled); last write ${
      fact.lastWrite === undefined ? "none recorded" : `${stamp(fact.lastWrite.at, timeZone)} by ${fact.lastWrite.by}`}`),
  ], REVIEW_BLOCK_CAP);
}

/** A recorder bound to one run directory, for the memory tools and `library_facts` (wiring/controller.ts). */
export type LibraryRecorder = {
  /** One row for `path` (relative to the run directory, or a memory file name), now. */
  record(path: string, op: LibraryOp, by: string): void;
  /** `turn:<conv>#<seq>` from a tool call's api, or `turn:<conversation id>` when its seq is unknown. */
  byTurn(api: { callId?: string; conversationId?: ConversationId }): string;
  facts(args: FactsArgs): Promise<string>;
};

export function createLibraryRecorder(deps: {
  database: SqliteDatabase;
  runDir: string;
  timeZone: string;
  convOf(conversationId: ConversationId): string | undefined;
  now?: () => number;
}): LibraryRecorder {
  const now = deps.now ?? Date.now;
  return {
    record(path, op, by) {
      const rel = areaOf(path) !== undefined ? path : `home/${path.includes("/") || /^[A-Z]+\.md$/.test(path) ? path : `memory/${path}`}`;
      if (areaOf(rel) !== undefined) void recordLibraryUse(deps.database, { at: now(), path: rel, op, by });
    },
    byTurn(api) {
      const conv = api.conversationId === undefined ? "unknown" : deps.convOf(api.conversationId) ?? String(api.conversationId);
      const seq = api.callId?.split(":")[0];
      return seq !== undefined && /^\d+$/.test(seq) ? `turn:${conv}#${seq}` : `turn:${conv}`;
    },
    facts: (args) => libraryFacts(deps.database, deps.runDir, args, now(), deps.timeZone),
  };
}

/** Ranges of line numbers: `1-3, 6`. */
const ranges = (numbers: readonly number[]): string => {
  const out: string[] = [];
  for (let i = 0; i < numbers.length; i += 1) {
    let j = i;
    while (j + 1 < numbers.length && numbers[j + 1] === numbers[j]! + 1) j += 1;
    out.push(j === i ? `${numbers[i]}` : `${numbers[i]}-${numbers[j]}`);
    i = j;
  }
  return out.join(", ");
};

const readText = (path: string): string | undefined => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

/** A snapshot name (`20261105-031200`, local time, agent/dream-persona.ts) as epoch milliseconds. */
const snapshotTime = (name: string): number => {
  const [y, mo, d, h, mi, s] = [name.slice(0, 4), name.slice(4, 6), name.slice(6, 8), name.slice(9, 11), name.slice(11, 13), name.slice(13, 15)].map(Number);
  return new Date(y!, mo! - 1, d!, h!, mi!, s!).getTime();
};

/** Lines of OPEN.md and MEMORY.md also in the newest snapshot at least 14 days old; none without one. */
function unchangedLines(home: string, now: number): string[] {
  const old = listSnapshots(home).find((name) => snapshotTime(name) <= now - UNCHANGED_DAYS * DAY_MS);
  if (old === undefined) return [];
  const dir = join(dirname(home), "persona-snapshots", old);
  return ["OPEN.md", "MEMORY.md"].flatMap((name) => {
    const before = readText(join(dir, name));
    const current = readText(join(home, name));
    if (before === undefined || current === undefined) return [];
    const kept = new Set(before.split("\n").map((line) => line.trim()).filter((line) => line !== ""));
    const numbers = current.split("\n").flatMap((line, index) => (line.trim() !== "" && kept.has(line.trim()) ? [index + 1] : []));
    return numbers.length === 0 ? [] : [`${name} lines ${ranges(numbers)} are the same as in snapshot ${old} (${UNCHANGED_DAYS}+ days old).`];
  });
}

/**
 * The index audit facts of the dream: memory topic files MEMORY.md does not name, its [[links]] with no
 * `home/memory/` file and where a file of that name is in `skill-lib/` or `features/`, files over their
 * cap, a `memory/INDEX.md` older than other memory files, the `workspace/tools/` count, and lines unchanged
 * for 14 days.
 */
export function auditFacts(runDir: string, disk: readonly DiskEntry[], now: number): string[] {
  const home = homeDirOf(runDir);
  const memoryText = readText(join(home, "MEMORY.md")) ?? "";
  const lines: string[] = [];
  const topics = disk.filter((entry) => /^home\/memory\/[^/]+\.md$/.test(entry.key)
    && !/\/\d{4}-\d{2}-\d{2}\.md$/.test(entry.key) && !entry.key.endsWith("/INDEX.md"));
  const unnamed = topics.filter((entry) => {
    const name = entry.key.slice("home/memory/".length);
    return !memoryText.includes(name) && !memoryText.includes(`[[${name.slice(0, -3)}]]`);
  }).map((entry) => entry.key.slice("home/".length));
  if (unnamed.length > 0) lines.push(`Memory files not named in MEMORY.md: ${unnamed.join(", ")}.`);
  const links = [...new Set([...memoryText.matchAll(/\[\[([^\]\n|#]+)(?:[|#][^\]\n]*)?\]\]/g)].map((match) => match[1]!.trim()))].sort();
  const unresolved = links.filter((link) => !disk.some((entry) => entry.key === `home/memory/${link}.md` || entry.key === `home/${link}.md` || entry.key === `home/memory/${link}`))
    .map((link) => {
      const found = disk.filter((entry) => entry.area !== "memory" && entry.key.split("/").some((part) => part === link || part === `${link}.md`)).map((entry) => entry.key);
      return `[[${link}]] -> ${found.length === 0 ? "not found" : found.slice(0, 3).join(", ")}`;
    });
  if (unresolved.length > 0) lines.push(`[[links]] in MEMORY.md with no home/memory/ file: ${unresolved.join("; ")}.`);
  const over = disk.filter((entry) => entry.area === "memory").flatMap((entry) => {
    const rel = entry.key.slice("home/".length);
    const cap = /^memory\/\d{4}-\d{2}-\d{2}\.md$/.test(rel) ? undefined : capOf(rel);
    const chars = cap === undefined ? 0 : readText(join(home, rel))?.length ?? 0;
    return cap !== undefined && chars > cap ? [`${entry.key} ${chars} of ${cap}`] : [];
  });
  if (over.length > 0) lines.push(`Over their cap in characters: ${over.join(", ")}.`);
  const index = disk.find((entry) => entry.key === "home/memory/INDEX.md");
  const newer = index === undefined ? 0 : disk.filter((entry) => entry.key.startsWith("home/memory/") && entry.key !== index.key && entry.mtime > index.mtime).length;
  if (newer > 0) lines.push(`memory/INDEX.md is older than ${newer} files in memory/.`);
  lines.push(`workspace/tools/: ${disk.filter((entry) => entry.area === "workspace-tools").length} files.`);
  lines.push(...unchangedLines(home, now));
  return lines;
}

/**
 * The dream's `[library]` block, at most 2000 characters: the counts, the entries written since the last
 * dream, the entries with no read or run in 30 days, and the index audit facts. Each list keeps its own
 * share of the characters, so a long list never hides the next one.
 */
export async function libraryBlock(database: SqliteDatabase, runDir: string, input: { now: number; since: number; timeZone: string }): Promise<string> {
  const disk = libraryOnDisk(runDir);
  const facts = await entryFacts(database, runDir, 30, input.now);
  const counts = LIBRARY_AREAS.map((area) => `${area} ${disk.filter((entry) => entry.area === area).length}`).join(", ");
  const used = facts.reduce((sum, fact) => sum + fact.reads + fact.runs, 0);
  // The newest write of each entry (a feature folder is one), oldest rows first so the last one kept wins.
  const newest = new Map<string, { path: string; by: string; at: number }>();
  for (const row of await database.all<{ path: string; by: string; at: number }>(
    "SELECT path, by, at FROM ha_library_use WHERE op IN ('write', 'remove') AND at > ? ORDER BY at ASC, id ASC", input.since,
  )) newest.set(entryOf(row.path), { ...row, path: entryOf(row.path) });
  const written = [...newest.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const onDisk = new Set(disk.map((entry) => entry.key));
  const unread = facts.filter((fact) => onDisk.has(fact.key) && fact.reads + fact.runs === 0).map((fact) => `- ${fact.key}`);
  return capLines([
    `[library] Files: ${counts}. Reads and runs in the last 30 days: ${used}. Entries written and then read or run by another task or turn (host:seed excluded): ${await reuseCount(database)}.`,
    capLines([`Written since the last dream:${written.length === 0 ? " none." : ""}`, ...written.map((row) => `- ${row.path} by ${row.by} ${stamp(row.at, input.timeZone)}`)], 450),
    capLines([`No read or run in 30 days:${unread.length === 0 ? " none." : ""}`, ...unread], 450),
    capLines(["Index audit:", ...auditFacts(runDir, disk, input.now)], 750),
  ], DREAM_BLOCK_CAP);
}
