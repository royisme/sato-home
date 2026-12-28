// The host's read-only search index for `memory_search` (k-ftssearch-1): SQLite FTS5 over text that the agent and
// the owner already wrote, pre-tokenized by `tokenize()` (agent/text-search.ts, Intl.Segmenter) into the
// `unicode61` tokenizer, because the trigram tokenizer finds no 2-character Chinese word. It mirrors, never
// decides: note, skill, tool-note, workspace-note and thread-folder lines, comment lines of workspace tools,
// journal lines, task objectives and results, the old turns and the scrubbed brain-turn traces under `turns/`
// (k-turntrace-1, one line per tool call), each with a scope (`shared`, `owner`, `self` or a
// thread's key `thread:id:<n>`) and the time facts the search shows. It writes no file. No fs.watch:
// `refreshIndex` stats the tracked files and advances one SQLite cursor per source, and `reindexFile` takes one
// written file at once (E3: it never fails its caller).
//
// Callers: agent/memory-search.ts (`refreshIndex`, `searchIndex`), agent/memory.ts and controller/brain-tools.ts
// (`reindexFile` after a write), wiring/controller.ts (`refreshIndex` once at start). A test passes a temp run
// directory and an in-memory database with the migrations.

import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import type { EntryRecord } from "@earendil-works/pi-durable";
import type { SqliteDatabase, SqliteExecutor } from "@earendil-works/pi-durable/storage/sqlite";
import { saidText } from "../coordinator/journal";
import { threadKey } from "../coordinator/threads";
import { entryText } from "./conversation-stream";
import { personaDirOf } from "./layout";
import { readThread, THREADS_DIR } from "./persona";
import { tokenize } from "./text-search";
import { parseTraceLine, scopeOfTraceDir, TURNS_DIR } from "./turn-trace";

/** A file larger than this many bytes is not indexed: a log or a dump, not a note. */
export const MAX_FILE_BYTES = 256 * 1024;

/** Directory entries one refresh looks at, at most, so a large thread folder never stalls a search. */
const WALK_CAP = 20_000;

/** How deep a walk of a note tree goes below its start directory. */
const WALK_DEPTH = 8;

/** Rows of one SQLite source read per transaction, so the first index of a long journal never holds the database long. */
const BATCH = 1000;

/** FTS5 candidates fetched by BM25 before the coverage re-rank. */
const CANDIDATES = 500;

/** A host-made input; it must not match a line that only quotes one later in its text. */
export const HOST_INPUT = /^(?:\[task report\]|\[handoff\]|\[wake\]|\[dream\]|\[routine )/;

/** A dated Markdown line, `- 2026-12-20 ...`; it must not match `- 12:30 ...`, a date with no dash before it, or `- 2026-1-2`. */
const DATED_LINE = /^-\s+(\d{4}-\d{2}-\d{2})(?!\d)/;

/** A comment line of a tool script (`#`, `//`, `/*`, `*`, `--` or `;` first); it must not match a `#!` line or a line of code. */
const COMMENT_LINE = /^(?:#(?!!)|\/\/|\/\*|\*|--|;)/;

/** The fixed conversations whose lines are the owner's (scope `owner`); `self` is the agent's own (scope `self`). */
const OWNER_CONVS = new Set(["page", "device", "telegram", "chat"]);

/** One indexed row as a search returns it, with its BM25 score (lower is better). */
export type IndexHit = {
  source: "file" | "line" | "task" | "entry";
  path: string | null;
  line: number | null;
  conv: string | null;
  /** The journal seq of a line, the entry id of an old turn, the ha_task_events rowid of a task result (null for an objective). */
  seq: number | null;
  task: string | null;
  scope: string;
  at: number;
  event_date: string | null;
  archived: number;
  text: string;
  terms: string;
  score: number;
};

type FileKind = { scope: string; archived: 0 | 1; comments: boolean; trace?: true };
type Tracked = { mtime: number; size: number; kind: FileKind };
/** Thread file names and work folders of the threads that exist, each to its thread's key. */
type Bound = { files: Map<string, string>; folders: Map<string, string> };

const INSERT = `INSERT INTO ha_search_doc (source, path, line, conv, seq, task, scope, at, event_date, archived, text, terms)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

/** The persona directory relative to the run directory, with `/` between parts (`home`, or `persona` before k-rundir-1's move). */
export const homeOf = (runDir: string, personaDir: string): string => relative(runDir, personaDir).split(sep).join("/");

async function boundOf(executor: SqliteExecutor, personaDir: string): Promise<Bound> {
  const bound: Bound = { files: new Map(), folders: new Map() };
  for (const row of await executor.all<{ id: number; name: string }>("SELECT id, name FROM ha_threads ORDER BY id")) {
    const key = threadKey(row.id);
    bound.files.set(row.name, key);
    const folder = readThread(personaDir, row.name)?.folder ?? row.name;
    if (!bound.folders.has(folder)) bound.folders.set(folder, key);
  }
  return bound;
}

/** Whether and how a path relative to the run directory is indexed; the one rule both the walk and `reindexFile` use. */
function classify(rel: string, home: string, bound: Bound): FileKind | undefined {
  const parts = rel.split("/");
  if (parts.some((part) => part === "" || part === ".." || part.startsWith("."))) return undefined;
  const md = rel.endsWith(".md");
  const shared = (comments = false): FileKind => ({ scope: "shared", archived: 0, comments });
  if (md && rel.startsWith(`${home}/memory/`)) {
    if (parts.at(-1) === "INDEX.md") return undefined;
    return { ...shared(), archived: rel.startsWith(`${home}/memory/archive/`) ? 1 : 0 };
  }
  if (rel.startsWith(`${home}/${TURNS_DIR}/`)) {
    const rest = rel.slice(home.length + TURNS_DIR.length + 2).split("/");
    const scope = rest.length === 2 && rest[1]!.endsWith(".jsonl") ? scopeOfTraceDir(rest[0]!) : undefined;
    return scope === undefined ? undefined : { scope, archived: 0, comments: false, trace: true };
  }
  if (rel.startsWith(`${home}/${THREADS_DIR}/`)) {
    const name = rel.slice(home.length + THREADS_DIR.length + 2);
    const scope = md && !name.includes("/") ? bound.files.get(name.slice(0, -3)) : undefined;
    return scope === undefined ? undefined : { scope, archived: 0, comments: false };
  }
  if (parts[0] === "skill-lib") {
    if (parts.length === 4 && parts[1] === "skills" && parts[3] === "SKILL.md") return shared();
    return parts.length === 3 && parts[1] === "tool-notes" && md ? shared() : undefined;
  }
  if (parts[0] !== "workspace" || parts.length < 3) return undefined;
  if (parts[1] === "notes") return md ? shared() : undefined;
  if (parts[1] === "tools") return parts.length === 3 ? shared(true) : undefined;
  const scope = md ? bound.folders.get(parts[1]!) : undefined;
  return scope === undefined ? undefined : { scope, archived: 0, comments: false };
}

/** A regular file's stat as tracked, or undefined for a link, a directory, a missing file or one over the size cap. */
function trackedOf(runDir: string, rel: string, kind: FileKind | undefined): Tracked | undefined {
  if (kind === undefined) return undefined;
  const stat = lstatSync(join(runDir, rel), { throwIfNoEntry: false });
  if (stat?.isFile() !== true || stat.size > MAX_FILE_BYTES) return undefined;
  return { mtime: Math.trunc(stat.mtimeMs), size: stat.size, kind };
}

/** Every indexed file on disk now; links, dot entries and `node_modules` are never entered. */
function trackedFiles(runDir: string, home: string, bound: Bound): Map<string, Tracked> {
  const found = new Map<string, Tracked>();
  let seen = 0;
  const walk = (rel: string, depth: number) => {
    let entries;
    try {
      entries = readdirSync(join(runDir, rel), { withFileTypes: true, encoding: "utf8" });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (++seen > WALK_CAP) return;
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const child = `${rel}/${entry.name}`;
      if (entry.isDirectory() && depth > 0) walk(child, depth - 1);
      if (!entry.isFile()) continue;
      const tracked = trackedOf(runDir, child, classify(child, home, bound));
      if (tracked !== undefined) found.set(child, tracked);
    }
  };
  walk(`${home}/memory`, WALK_DEPTH);
  walk(`${home}/${THREADS_DIR}`, 0);
  walk("skill-lib/skills", 1);
  walk("skill-lib/tool-notes", 0);
  walk("workspace/tools", 0);
  walk("workspace/notes", WALK_DEPTH);
  for (const folder of bound.folders.keys()) walk(`workspace/${folder}`, WALK_DEPTH);
  walk(`${home}/${TURNS_DIR}`, 1);
  return found;
}

/** The indexed lines of one file's text: non-empty lines, or only comment lines of a tool; a binary file has none. */
function fileRows(raw: string, kind: FileKind): { line: number; text: string; terms: string; date: string | null }[] {
  if (raw.includes("\0")) return [];
  return raw.split(/\r?\n/).flatMap((value, index) => {
    const text = kind.trace === true ? parseTraceLine(value.trim()) ?? "" : value.trim();
    if (text === "" || (kind.comments && !COMMENT_LINE.test(text))) return [];
    const terms = tokenize(text).join(" ");
    return terms === "" ? [] : [{ line: index + 1, text, terms, date: DATED_LINE.exec(text)?.[1] ?? null }];
  });
}

/** Replace one file's rows; with no `tracked` the file leaves the index. Returns the rows written. */
async function indexFile(tx: SqliteExecutor, runDir: string, rel: string, tracked?: Tracked): Promise<number> {
  await tx.run("DELETE FROM ha_search_doc WHERE path = ?", rel);
  if (tracked === undefined) {
    await tx.run("DELETE FROM ha_search_file WHERE path = ?", rel);
    return 0;
  }
  let raw = "";
  try {
    raw = readFileSync(join(runDir, rel), "utf8");
  } catch {
    // Unreadable now: it is tracked with no rows and read again when its stat changes.
  }
  const rows = fileRows(raw, tracked.kind);
  for (const row of rows) {
    await tx.run(INSERT, "file", rel, row.line, null, null, null, tracked.kind.scope, tracked.mtime, row.date, tracked.kind.archived, row.text, row.terms);
  }
  await tx.run(
    "INSERT INTO ha_search_file (path, mtime_ms, size) VALUES (?, ?, ?) ON CONFLICT(path) DO UPDATE SET mtime_ms = excluded.mtime_ms, size = excluded.size",
    rel, tracked.mtime, tracked.size,
  );
  return rows.length;
}

/** The scope of a journal line by its conversation. */
const scopeOfConv = (conv: string): string => OWNER_CONVS.has(conv) ? "owner" : conv;

const parse = (text: string): Record<string, unknown> | undefined => {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null ? value as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
};

type Doc = { source: IndexHit["source"]; conv?: string; seq?: number; task?: string; scope: string; at: number; text: string };

/** One cursor source: rows after `from`, at most BATCH, each with its cursor value and the document it gives (if any). */
type Source = { name: string; read(tx: SqliteExecutor, from: number): Promise<{ next: number; doc?: Doc }[]> };

const SOURCES: Source[] = [
  {
    name: "events",
    read: async (tx, from) => (await tx.all<{ seq: number; at: number; kind: "owner_said" | "agent_said" | "summary"; conv: string; payload: string }>(
      `SELECT seq, at, kind, conv, payload FROM ha_events WHERE seq > ? AND kind IN ('owner_said', 'agent_said', 'summary')
        AND conv IS NOT NULL ORDER BY seq LIMIT ${BATCH}`, from,
    )).map((row) => {
      const payload = parse(row.payload);
      const text = payload === undefined ? "" : saidText({ kind: row.kind, payload }).trim();
      const host = row.kind === "owner_said" && HOST_INPUT.test(text);
      return { next: row.seq, ...(host ? {} : { doc: { source: "line", conv: row.conv, seq: row.seq, scope: scopeOfConv(row.conv), at: row.at, text } }) };
    }),
  },
  {
    name: "tasks",
    read: async (tx, from) => (await tx.all<{ rowid: number; id: string; objective: string; created_at: number }>(
      `SELECT rowid, id, objective, created_at FROM ha_tasks WHERE rowid > ? ORDER BY rowid LIMIT ${BATCH}`, from,
    )).map((row) => ({ next: row.rowid, doc: { source: "task", task: row.id, scope: "owner", at: row.created_at, text: row.objective.trim() } })),
  },
  {
    name: "task_results",
    read: async (tx, from) => (await tx.all<{ rowid: number; task: string; payload: string; created_at: number }>(
      `SELECT rowid, task, payload, created_at FROM ha_task_events WHERE rowid > ? AND kind = 'result' ORDER BY rowid LIMIT ${BATCH}`, from,
    )).map((row) => {
      const text = parse(row.payload)?.text;
      return { next: row.rowid, doc: { source: "task", task: row.task, seq: row.rowid, scope: "owner", at: row.created_at, text: typeof text === "string" ? text.trim() : "" } };
    }),
  },
  {
    name: "entries",
    read: async (tx, from) => {
      if (await tx.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'entries'") === undefined) return [];
      return (await tx.all<{ id: number; record: string }>(`SELECT id, record FROM entries WHERE id > ? ORDER BY id LIMIT ${BATCH}`, from)).map((row) => {
        // A boundary: pi-durable's stored record, read back as the type it wrote.
        const record = parse(row.record) as EntryRecord | undefined;
        if (record?.kind !== "pi.user" && record?.kind !== "pi.assistant") return { next: row.id };
        const text = entryText(record).trim();
        const at = (record.model?.[0] as { timestamp?: unknown } | undefined)?.timestamp;
        if (typeof at !== "number" || (record.kind === "pi.user" && HOST_INPUT.test(text))) return { next: row.id };
        return { next: row.id, doc: { source: "entry", seq: row.id, scope: "owner", at, text } };
      });
    },
  },
];

/** Advance one source by one batch; returns the rows read and the documents written. */
async function advance(tx: SqliteExecutor, source: Source): Promise<{ read: number; rows: number }> {
  const from = (await tx.get<{ value: number }>("SELECT value FROM ha_search_cursor WHERE name = ?", source.name))?.value ?? 0;
  const rows = await source.read(tx, from);
  let written = 0;
  for (const { doc } of rows) {
    const terms = doc === undefined ? "" : tokenize(doc.text).join(" ");
    if (doc === undefined || terms === "") continue;
    await tx.run(INSERT, doc.source, null, null, doc.conv ?? null, doc.seq ?? null, doc.task ?? null, doc.scope, doc.at, null, 0, doc.text, terms);
    written++;
  }
  if (rows.length > 0) {
    await tx.run(
      "INSERT INTO ha_search_cursor (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value",
      source.name, rows.at(-1)!.next,
    );
  }
  return { read: rows.length, rows: written };
}

/**
 * Bring the index up to date: changed, new and removed tracked files by their stat, then every SQLite source from
 * its cursor. Throws on a database error; the search calls it before each query and logs a failure.
 */
export async function refreshIndex(database: SqliteDatabase, runDir: string, personaDir: string = personaDirOf(runDir)): Promise<{ files: number; rows: number }> {
  const home = homeOf(runDir, personaDir);
  let files = 0;
  let rows = 0;
  await database.transaction(async (tx) => {
    const found = trackedFiles(runDir, home, await boundOf(tx, personaDir));
    const known = new Map((await tx.all<{ path: string; mtime_ms: number; size: number }>("SELECT path, mtime_ms, size FROM ha_search_file"))
      .map((row) => [row.path, row]));
    for (const path of known.keys()) {
      if (found.has(path)) continue;
      await indexFile(tx, runDir, path);
      files++;
    }
    for (const [path, tracked] of found) {
      const old = known.get(path);
      if (old?.mtime_ms === tracked.mtime && old.size === tracked.size) continue;
      rows += await indexFile(tx, runDir, path, tracked);
      files++;
    }
  });
  for (const source of SOURCES) {
    for (;;) {
      const step = await database.transaction((tx) => advance(tx, source));
      rows += step.rows;
      if (step.read < BATCH) break;
    }
  }
  return { files, rows };
}

/** The path relative to the run directory with links resolved (`persona/` names `home/`), or undefined outside it. */
function relOf(runDir: string, path: string): string | undefined {
  const real = (value: string) => {
    try {
      return realpathSync(value);
    } catch {
      return value;
    }
  };
  const rel = relative(real(runDir), join(real(dirname(path)), basename(path)));
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return undefined;
  return rel.split(sep).join("/");
}

/**
 * Index one file just written, moved or removed (k-ftssearch-1), so the next search sees it with no stat walk.
 * A path the index does not track changes nothing. Recording never fails the write (E3): an error is one stage line.
 */
export async function reindexFile(
  database: SqliteDatabase,
  runDir: string,
  path: string,
  onStage?: (stage: string, fields?: Record<string, unknown>) => void,
  personaDir: string = personaDirOf(runDir),
): Promise<void> {
  try {
    const rel = relOf(runDir, path);
    if (rel === undefined) return;
    await database.transaction(async (tx) => {
      const kind = classify(rel, homeOf(runDir, personaDir), await boundOf(tx, personaDir));
      await indexFile(tx, runDir, rel, trackedOf(runDir, rel, kind));
    });
  } catch (error) {
    onStage?.("search_index_failed", { step: "reindex", message: error instanceof Error ? error.message : String(error) });
  }
}

/** Matched query terms of a row, by its stored terms. */
const coverage = (row: IndexHit, wanted: ReadonlySet<string>): number => new Set(row.terms.split(" ").filter((term) => wanted.has(term))).size;

/**
 * The best rows for these query terms: FTS5 `MATCH` of any term, filtered by scope (`undefined`: every scope), by
 * the archive flag and by `since` (file lines have no time window), the top candidates by `bm25()`, then ranked by
 * matched-term coverage (more first), BM25, and newer first, as `rankDocuments` ranks (agent/text-search.ts).
 */
export async function searchIndex(database: SqliteDatabase, query: {
  terms: readonly string[];
  scopes?: readonly string[];
  includeArchived: boolean;
  since: number;
  limit: number;
}): Promise<IndexHit[]> {
  const wanted = new Set(query.terms);
  if (wanted.size === 0 || query.limit <= 0) return [];
  const match = [...wanted].map((term) => `"${term.replaceAll('"', '""')}"`).join(" OR ");
  const scopes = query.scopes ?? [];
  const rows = await database.all<IndexHit>(
    `SELECT d.source, d.path, d.line, d.conv, d.seq, d.task, d.scope, d.at, d.event_date, d.archived, d.text, d.terms,
        bm25(ha_search) AS score
      FROM ha_search JOIN ha_search_doc d ON d.id = ha_search.rowid
      WHERE ha_search MATCH ?${query.scopes === undefined ? "" : ` AND d.scope IN (${scopes.map(() => "?").join(", ")})`}
        AND (? = 1 OR d.archived = 0) AND (d.source = 'file' OR d.at >= ?)
      ORDER BY score LIMIT ${CANDIDATES}`,
    match, ...scopes, query.includeArchived ? 1 : 0, query.since,
  );
  return rows
    .map((row) => ({ row, covered: coverage(row, wanted) }))
    .sort((a, b) => b.covered - a.covered || a.row.score - b.row.score || b.row.at - a.row.at)
    .slice(0, query.limit)
    .map(({ row }) => row);
}