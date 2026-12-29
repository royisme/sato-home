// Memory: the daily notes the voice agent appends to, and the on-demand reads
// (docs/second-brain.md sections 1, 2 and 5).
//
// Three rules shape this file:
// - Nothing is written before the secret scan: a note that looks like a key is refused, never
//   logged. The refusal names the pattern for the host log, while the model only hears that it was
//   not saved.
// - The notes are plain Markdown the owner can read and edit: `memory/YYYY-MM-DD.md`, one line per
//   note. The cap is small, so a note stays one short fact and a file stays a day.
// - Note reads and writes stay inside the memory directory: a name with a slash, a `..` or a symlink is
//   refused, because `memory_read` must not become a file tool (RULES.md).

import {
  appendFileSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  type Dirent,
} from "node:fs";
import { dirname, join } from "node:path";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import type { Conv } from "../coordinator/journal";
import type { Label } from "../coordinator/threads";
import { findMemory, type SearchScope } from "./memory-search";
import { reindexFile } from "./search-index";
import { resolveEnv } from "../config";
import { SECRET_KEYS } from "../config/env-store";
import { loadSharedKeys, SECRET_VALUE_MIN } from "../config/shared-keys";
import { editMemory, type EditResult, type MemoryEdit } from "./memory-write";
import { providerKeys } from "./provider-keys";

/** One note's character cap: a short fact, not a transcript. */
export const NOTE_CAP = 1000;

/** One daily file's character cap; past it a note is refused rather than appended. */
export const FILE_CAP = 20000;

/** What `readMemory` returns at most: one tool result stays small. */
export const MEMORY_READ_CAP = 6000;

/** The old index file (s-memidx-1, removed by k-mem-3): one may still be on disk, so it is no note. */
const INDEX_NAME = "INDEX.md";

/** `lstat` as a value: `undefined` when the path is not there. */
const lstatOrUndefined = (path: string) => {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
};

const pad = (value: number) => `${value}`.padStart(2, "0");

/** The local date of a note's file name; the owner's own clock, not UTC. */
export const noteDate = (now: Date) =>
  `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;

/** The local time a note was written, as the daily file shows it. */
export const noteTime = (now: Date) => `${pad(now.getHours())}:${pad(now.getMinutes())}`;

/**
 * The values of the secret environment keys (`config/env-store.ts` SECRET_KEYS), the owner-shared
 * keys (`config/shared-keys.ts`) and the provider keys of pi's models.json (`agent/provider-keys.ts`)
 * that are set and long enough to be a real key. A note repeating one of them would put a key in
 * the persona directory, which RULES forbid, so the scan looks for them.
 */
export function envSecretValues(
  env: Record<string, string | undefined> = resolveEnv(),
  shared: Record<string, string> = loadSharedKeys().keys,
  providers: readonly string[] = providerKeys(),
): string[] {
  return [
    ...Object.entries(env).flatMap(([name, value]) =>
      SECRET_KEYS.includes(name) && value !== undefined ? [value] : []),
    ...Object.values(shared),
    ...providers,
  ].filter((value) => value.length >= SECRET_VALUE_MIN);
}

/**
 * The secret patterns, in the order they are tried; the first pattern that matches anywhere names
 * the refusal. Each name is for the host log, never for the model or the page. No regex carries a
 * `g` flag, so `test` stays stateless; `scrubSecrets` adds one to replace every match at once.
 */
const SECRET_PATTERNS: readonly { name: string; re: RegExp }[] = [
  { name: "private key block", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  // The provider key shapes RULES cares about: OpenAI/Anthropic-style, Google, GitHub, Slack.
  { name: "sk- key", re: /\bsk-[A-Za-z0-9_-]{8,}/ },
  { name: "google api key", re: /\bAIza[0-9A-Za-z_-]{10,}/ },
  { name: "github token", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{10,}/ },
  { name: "slack token", re: /\bxox[bap]-[A-Za-z0-9-]{8,}/ },
  { name: "bearer token", re: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/i },
  // `GEMINI_API_KEY = ...`, `token: ...`, `my_secret=...`: the name says what it is.
  { name: "key assignment", re: /\b[A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD)\s*[=:]\s*\S{8,}/i },
  {
    // A run of key-like characters with a digit and a letter that follows a word naming it (`key`,
    // `token`, `secret`, `password`, `密钥`, `密码`) within 20 characters on the same line. It must
    // not match a link or path (a `/` before the run), a `[secret]` mark, another line, or a run
    // shorter than 32 characters. The lookaheads hold the run's edges and its character classes
    // and the lookbehind is bounded, so a 1 MB text preview scrubs in milliseconds (k-artifacts-1).
    name: "named long run",
    re: /(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]{32,}(?![A-Za-z0-9_-]))(?=[A-Za-z0-9_-]*[0-9])(?=[A-Za-z0-9_-]*[A-Za-z])(?<=(?:key|token|(?<!\[)secret|password|密钥|密码)[^\n/]{0,20})[A-Za-z0-9_-]{32,}/i,
  },
  {
    // A run of key-like characters with a mixed (digit and letter) piece of 14 or more. It must not
    // match a piece of exactly 32, 40 or 64 hex characters unless `_` stands before it, so a uuid,
    // a link, a file name, a job id and a git SHA stay whole while `sk_<hex>` and `dop_v1_<hex>`
    // go. The lookaheads hold the run's edges, length and mixed piece without backtracking, so a
    // 1 MB text preview scrubs in milliseconds (k-artifacts-1).
    name: "long key-like run",
    re: /(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]{32,}(?![A-Za-z0-9_-]))(?=[A-Za-z0-9_-]*?(?<![A-Za-z0-9])(?!(?<!_)(?:[0-9a-fA-F]{32}|[0-9a-fA-F]{40}|[0-9a-fA-F]{64})(?![A-Za-z0-9]))(?=[A-Za-z]*[0-9])(?=[0-9]*[A-Za-z])[A-Za-z0-9]{14,})[A-Za-z0-9_-]{32,}/,
  },
];

/**
 * The name of the first secret pattern a text matches, or `undefined` when it is clean. The env
 * values are injected so a test never depends on the machine's own environment.
 */
export function scanSecrets(
  text: string,
  envValues: readonly string[] = envSecretValues(),
): string | undefined {
  for (const pattern of SECRET_PATTERNS) {
    if (pattern.re.test(text)) return pattern.name;
  }
  for (const value of envValues) {
    if (value.length >= SECRET_VALUE_MIN && text.includes(value)) return "environment value";
  }
  return undefined;
}

/** What a secret becomes in a mirrored log line: gone, but visibly so. */
export const REDACTED = "[secret]";

/**
 * Remove every secret `scanSecrets` would name, so a mirrored log line (s-log-1) keeps its shape
 * but never a key: each match, and each environment value, becomes `[secret]`.
 */
export function scrubSecrets(
  text: string,
  envValues: readonly string[] = envSecretValues(),
): string {
  let out = text;
  for (const value of envValues) {
    if (value.length >= SECRET_VALUE_MIN) out = out.split(value).join(REDACTED);
  }
  for (const { re } of SECRET_PATTERNS) {
    out = out.replace(new RegExp(re.source, `${re.flags}g`), REDACTED);
  }
  return out;
}

/** What a write did; a refusal says why, and only a secret keeps the pattern out of `message`. */
export type AppendResult =
  | { saved: true; file: string }
  | { saved: false; kind: "secret"; pattern: string }
  | { saved: false; kind: "refused" | "failed"; message: string };

/** The body of one note file; `truncated` says the cap cut it. */
export type ReadResult =
  | { read: true; file: string; text: string; truncated: boolean }
  | { read: false; message: string };

/** One note is one line: runs of whitespace (a pasted newline included) become one space. */
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/**
 * Append one note to today's file, after the secret scan and the `lstat` refusals.
 * `now` is the owner's clock: it names the file and the line's time, and a test passes it.
 */
export function appendNote(
  memoryDir: string,
  text: string,
  now: Date = new Date(),
  envValues: readonly string[] = envSecretValues(),
): AppendResult {
  const note = oneLine(text);
  if (note === "") return { saved: false, kind: "refused", message: "the note is empty" };
  if (note.length > NOTE_CAP) {
    return {
      saved: false,
      kind: "refused",
      message: `the note is longer than ${NOTE_CAP} characters`,
    };
  }
  const pattern = scanSecrets(note, envValues);
  if (pattern !== undefined) return { saved: false, kind: "secret", pattern };

  const dirStat = lstatOrUndefined(memoryDir);
  if (dirStat?.isSymbolicLink() === true) {
    return { saved: false, kind: "refused", message: "the memory directory is a symlink" };
  }
  if (dirStat !== undefined && !dirStat.isDirectory()) {
    return { saved: false, kind: "refused", message: "the memory path is not a directory" };
  }

  const date = noteDate(now);
  const file = `${date}.md`;
  const path = join(memoryDir, file);
  const fileStat = lstatOrUndefined(path);
  if (fileStat?.isSymbolicLink() === true) {
    return { saved: false, kind: "refused", message: `${file} is a symlink` };
  }
  if (fileStat !== undefined && !fileStat.isFile()) {
    return { saved: false, kind: "refused", message: `${file} is not a plain file` };
  }

  let existing: string;
  try {
    existing = fileStat === undefined ? "" : readFileSync(path, "utf8");
  } catch {
    return { saved: false, kind: "failed", message: `could not read ${file}` };
  }
  // A new file starts with its date as a heading; an existing one keeps it and the line follows.
  const head = existing === "" ? `# ${date}\n\n` : existing.endsWith("\n") ? "" : "\n";
  const addition = `${head}- ${noteTime(now)} ${note}\n`;
  if (existing.length + addition.length > FILE_CAP) {
    return {
      saved: false,
      kind: "refused",
      message: `${file} is full (${FILE_CAP} characters)`,
    };
  }
  try {
    // Checked by `lstat` above, so the append never follows a link made after the check.
    mkdirSync(memoryDir, { recursive: true, mode: 0o700 });
    appendFileSync(path, addition, { encoding: "utf8", mode: 0o600 });
  } catch {
    return { saved: false, kind: "failed", message: `could not write ${file}` };
  }
  return { saved: true, file };
}

/**
 * The note files, newest first: a daily file is named by its date, and a topic file (written by
 * the dream pass) sorts by when it changed. A symlink is never followed.
 */
export function noteFiles(memoryDir: string): { name: string; path: string; mtimeMs: number }[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(memoryDir, { withFileTypes: true, encoding: "utf8" });
  } catch {
    return [];
  }
  const files: { name: string; path: string; mtimeMs: number }[] = [];
  for (const entry of entries) {
    // Only a plain `.md` file is a note: a directory, a symlink or an old index is skipped.
    if (!entry.isFile() || !entry.name.endsWith(".md") || entry.name === INDEX_NAME) continue;
    const path = join(memoryDir, entry.name);
    files.push({
      name: entry.name,
      path,
      mtimeMs: statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0,
    });
  }
  return files.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
}

/** A plain note name: no path separator, no `..`, and it must be a `.md` file. */
const PLAIN_NOTE = /^[A-Za-z0-9._-]+\.md$/;

/**
 * Read one note by its plain file name inside the memory directory, at most
 * `cap` characters (default `MEMORY_READ_CAP`; k-libread-1 adds `cap` so the page reads whole files
 * while the memory tool stays bounded). Anything that could leave the directory is refused: a slash,
 * a `..`, a symlink, a directory.
 */
export function readMemory(memoryDir: string, file: string, cap: number = MEMORY_READ_CAP): ReadResult {
  const name = file.trim();
  if (!PLAIN_NOTE.test(name) || name.includes("..")) {
    return { read: false, message: `"${name}" is not a memory file name.` };
  }
  const path = join(memoryDir, name);
  const stat = lstatOrUndefined(path);
  if (stat === undefined) return { read: false, message: `No memory file named ${name}.` };
  if (stat.isSymbolicLink()) return { read: false, message: `${name} is a symlink, so it is not read.` };
  if (!stat.isFile()) return { read: false, message: `${name} is not a plain file.` };
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return { read: false, message: `Could not read ${name}.` };
  }
  if (raw.length <= cap) return { read: true, file: name, text: raw, truncated: false };
  return { read: true, file: name, text: raw.slice(0, cap), truncated: true };
}

/** One stage line: names and numbers, never a key and never a note's text. */
export type Stage = (stage: string, fields?: Record<string, unknown>) => void;

/** What `memory_search` takes beside its words (k-ftssearch-1); `conversationId` is the calling turn's. */
export type SearchOptions = { scope?: SearchScope; includeArchived?: boolean; conversationId?: ConversationId };

/** What the voice tools reach, bound to one persona directory. */
export type MemoryActions = {
  append(text: string): AppendResult;
  edit(edit: MemoryEdit): Promise<EditResult>;
  search(query: string, days?: number, limit?: number, options?: SearchOptions): Promise<string[]>;
  read(file: string): ReadResult;
};

/**
 * Bind the calls to `personaDir`. `now` is injectable so a test writes a known day,
 * and `envValues` so the scan matches the real environment without reading it in a test.
 *
 * Writes say what happened on stage: the pattern name of a refusal is for the host log, while
 * the model hears only "not saved", and a note's text is never logged.
 */
export function createMemoryActions(options: {
  personaDir: string;
  /** The run directory the search index walks (k-ftssearch-1); the persona directory's parent by default, as `personaDirOf` places it. */
  runDir?: string;
  database: SqliteDatabase;
  timeZone: string;
  /** The text a conversation is named by in a search hit (`threads.label`, k-spaceid-1). */
  label: Label;
  /** The conversation of a tool call's id (`threads.convOf`), which sets a search's default scope; absent reads as the old conversation. */
  convOf?(conversationId: ConversationId): Conv | undefined;
  refreshOpenNotes?(): Promise<void>;
  envValues?: () => readonly string[];
  now?: () => Date;
  onStage?: Stage;
}): MemoryActions {
  const memoryDir = join(options.personaDir, "memory");
  const envValues = options.envValues ?? envSecretValues;
  const now = options.now ?? (() => new Date());
  const onStage = options.onStage ?? (() => {});
  const runDir = options.runDir ?? dirname(options.personaDir);
  // k-ftssearch-1: a saved file reaches the search index at once; reindexFile never rejects (E3 inside).
  const reindex = (file: string) => reindexFile(options.database, runDir, join(options.personaDir, file), onStage, options.personaDir);
  return {
    append: (text) => {
      const result = appendNote(memoryDir, text, now(), envValues());
      if (result.saved) {
        // append stays synchronous for its callers; the reindex logs its own failure.
        void reindex(`memory/${result.file}`);
        onStage("memory_saved", { file: result.file });
      } else if (result.kind === "secret") {
        onStage("memory_refused", { reason: "secret", pattern: result.pattern });
      } else onStage("memory_refused", { reason: result.kind, message: result.message });
      return result;
    },
    edit: async (edit) => {
      const result = editMemory({ personaDir: options.personaDir, edit, now: now(), envValues: envValues(), onStage });
      if (result.saved) {
        onStage("memory_saved", { file: result.file, op: result.op, chars: result.chars, cap: result.cap });
        await reindex(result.file);
        if (result.to !== undefined) await reindex(result.to);
        if (result.file === "OPEN.md") await options.refreshOpenNotes?.();
      } else if (result.kind === "secret") {
        onStage("memory_refused", { reason: "secret", pattern: result.pattern });
      } else onStage("memory_refused", { reason: result.kind, message: result.message });
      return result;
    },
    search: (query, days, limit, search = {}) => findMemory({
      runDir, personaDir: options.personaDir, database: options.database, timeZone: options.timeZone,
      now: now().getTime(), query, days, limit, scope: search.scope, includeArchived: search.includeArchived,
      conv: search.conversationId === undefined ? undefined : options.convOf?.(search.conversationId),
      label: options.label, onStage,
    }),
    read: (file) => readMemory(memoryDir, file),
  };
}
