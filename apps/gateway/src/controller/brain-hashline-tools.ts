// The brain's anchored read and edit tools (k-hashline-1): `hashline_read` shows a slice of a file with a
// `LINE#ID` tag on every line, and `hashline_edit` changes lines named by those tags, so a multi-line edit
// needs no exact quote of the old text and an edit made against a stale read is refused with the current
// tags. The engine is controller/hashline.ts; only controller/brain-tools.ts builds these, after glob and
// grep. Every call keeps the fences of brain-tools.ts and brain-search-tools.ts: the path resolves inside
// the run directory (its real path too), key-shaped file names are refused, the shared gate judges the
// path first, an edit passes the tool-notes and persona caps, and returned lines are scrubbed. A test
// builds them with a temp root, its own scope and a temp home.

import { chmodSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, relative } from "node:path";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { arr, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { recordGuardDecision } from "../agent/friction-facts";
import { recordLibraryUse, trackedPath } from "../agent/library-use";
import { scrubSecrets } from "../agent/memory";
import { personaCapRefusal } from "../agent/memory-write";
import { reindexFile } from "../agent/search-index";
import { toolNotesRefusal } from "../agent/tool-notes";
import { decide, type Scope } from "../claude/policy";
import { insideOf, isSensitiveName } from "./brain-search-tools";
import { toolPath } from "./brain-tools";
import { applyHashlineEdits, formatLineTag, parseTag, type HashlineEdit } from "./hashline";

export type BrainHashlineDeps = {
  /** The run directory root: no call may leave it. */
  root: string;
  /** The turn's work directory, where a relative path starts and what shown paths are relative to; absent: the root. */
  cwd?: string;
  /** The home `~` expands to. */
  home: string;
  /** The brain's gate scope (`brainScope`). */
  scope: Scope;
  /** The secret values scrubbed from returned lines, read at call time; absent: only key shapes are scrubbed. */
  envValues?: () => readonly string[];
  /** Where refusals, library use and re-indexing are recorded; absent records nothing. */
  database?: SqliteDatabase;
  /** Who a library-use row names (`turn:<conv>#<seq>`); absent: `turn`. */
  by?: string;
};

/** Lines shown by one read when no `limit` is given. */
const READ_DEFAULT = 200;
/** The most lines one read shows. */
const READ_MAX = 500;
/** The most edits one call applies. */
const EDITS_MAX = 50;
/** Files larger than this are neither read nor edited here. */
const FILE_BYTES = 2 * 1024 * 1024;
/** Bytes probed for a NUL, which marks a binary file. */
const BINARY_PROBE = 4096;
/** Lines of updated tags shown around the first changed line after an edit. */
const AFTER_CONTEXT = 2;
/** A UTF-8 byte order mark, kept off line 1 while hashing and written back unchanged. */
const BOM = "\u{FEFF}";

const text = (value: string, isError = false) => ({ ...(isError ? { isError: true } : {}), output: [{ type: "text" as const, text: value }] });

type Opened = { absolute: string; real: string; rel: string; content: string; bom: boolean; mode: number };

export function createBrainHashlineTools(deps: BrainHashlineDeps): ToolRegistration[] {
  const cwd = deps.cwd ?? deps.root;
  const scrub = (value: string): string => scrubSecrets(value, deps.envValues?.() ?? []);
  let realRoot: string | undefined;
  const rootReal = (): string => (realRoot ??= realpathSync(deps.root));

  /** The fenced, gated and read file of a `path` argument, or the refusal text. */
  async function open(path: string, name: "Read" | "Edit"): Promise<Opened | string> {
    const absolute = toolPath(path, deps.home, cwd);
    if (!insideOf(absolute, deps.root)) return `refused: ${path} is outside the run directory.`;
    let real: string;
    try {
      real = realpathSync(absolute);
    } catch {
      return `not found: ${path}`;
    }
    if (!insideOf(real, rootReal())) return `refused: ${path} leaves the run directory through a symlink.`;
    if (isSensitiveName(basename(absolute)) || isSensitiveName(basename(real))) return `refused: ${path} is a key or env file.`;
    const verdict = decide(name, { file_path: absolute }, deps.scope);
    if (verdict.decision !== "allow") {
      if (deps.database !== undefined) {
        await recordGuardDecision(deps.database, { at: Date.now(), source: "brain", decision: verdict.decision, reason: verdict.reason, tool: name, input: { file_path: absolute } });
      }
      return verdict.reason + (verdict.decision === "ask" ? ". A turn cannot ask the owner; a task can (start_task)." : "");
    }
    const stat = statSync(real);
    if (stat.isDirectory()) return `refused: ${path} is a directory.`;
    if (stat.size > FILE_BYTES) return `refused: ${path} is over 2 MB.`;
    const buffer = readFileSync(real);
    if (buffer.subarray(0, BINARY_PROBE).includes(0)) return `refused: ${path} is a binary file.`;
    const raw = buffer.toString("utf8");
    const bom = raw.startsWith(BOM);
    return { absolute, real, rel: relative(cwd, absolute) || basename(absolute), content: bom ? raw.slice(BOM.length) : raw, bom, mode: stat.mode & 0o7777 };
  }

  /** The lines of a file as the engine counts them: without the final newline, split on either line ending. */
  const linesOf = (content: string): string[] => (content === "" ? [] : content.replace(/\r?\n$/, "").split(/\r?\n/));
  /** Lines `from`..`to` (1-based, inclusive) as scrubbed `LINE#ID:text` rows; the tag hashes the real line. */
  const tagged = (lines: readonly string[], from: number, to: number): string =>
    lines.slice(from - 1, to).map((line, index) => `${formatLineTag(from + index, line)}:${scrub(line)}`).join("\n");

  /** k-libuse-1 and k-ftssearch-1: a library file read or written is one use row, and a written file is re-indexed (E3 inside each). */
  async function recordUse(absolute: string, op: "read" | "write"): Promise<void> {
    if (deps.database === undefined) return;
    const path = trackedPath(deps.root, cwd, absolute);
    if (path !== undefined) await recordLibraryUse(deps.database, { at: Date.now(), path, op, by: deps.by ?? "turn" });
    if (op === "write") await reindexFile(deps.database, deps.root, absolute);
  }

  const hashlineRead = defineTool({
    name: "hashline_read",
    description: `Read a text file inside the run directory with a LINE#ID tag before every line, as \`12#ZP:text\`, for use with hashline_edit. \`offset\` is the first line (default 1), \`limit\` the number of lines (default ${READ_DEFAULT}, max ${READ_MAX}). Refuses directories, binary files, files over 2 MB and key or env files. Returns a header \`[Showing lines A-B of N in <path>]\` and the tagged lines.`,
    parameters: obj({
      path: str({ minLength: 1 }),
      offset: opt(int({ minimum: 1 })),
      limit: opt(int({ minimum: 1, maximum: READ_MAX })),
    }),
    replay: "safe",
    execute: async (args) => {
      const opened = await open(args.path, "Read");
      if (typeof opened === "string") return text(opened, true);
      const lines = linesOf(opened.content);
      const rel = scrub(opened.rel);
      if (lines.length === 0) return text(`[${rel} is empty: 0 lines]`);
      const from = args.offset ?? 1;
      if (from > lines.length) return text(`offset ${from} is past the end of ${rel} (${lines.length} lines).`, true);
      const to = Math.min(lines.length, from - 1 + Math.min(args.limit ?? READ_DEFAULT, READ_MAX));
      await recordUse(opened.absolute, "read");
      const more = to < lines.length ? `\n[${lines.length - to} more lines: offset ${to + 1} continues]` : "";
      return text(`[Showing lines ${from}-${to} of ${lines.length} in ${rel}]\n${tagged(lines, from, to)}${more}`);
    },
  });

  const hashlineEdit = defineTool({
    name: "hashline_edit",
    description: `Edit an existing text file inside the run directory by LINE#ID tags from hashline_read. Each edit is \`replace\` (\`pos\`, or the inclusive range \`pos\`..\`end\`, becomes \`lines\`; empty \`lines\` deletes it), \`append\` (\`lines\` after \`pos\`, or at the end of the file without \`pos\`) or \`prepend\` (\`lines\` before \`pos\`, or at the start without \`pos\`). Every tag refers to the file as last read; all edits apply together, at most ${EDITS_MAX}. If any tag no longer matches the file, nothing is written and the current tags around each changed line are returned. Keeps line endings. Returns the changed line count and the updated tags around the first change.`,
    parameters: obj({
      path: str({ minLength: 1 }),
      edits: arr(obj({
        op: oneOf(["replace", "append", "prepend"]),
        pos: opt(str()),
        end: opt(str()),
        lines: arr(str()),
      }), { minItems: 1, maxItems: EDITS_MAX }),
    }),
    replay: "unsafe",
    execute: async (args) => {
      let edits: HashlineEdit[];
      try {
        edits = args.edits.map((edit, index): HashlineEdit => {
          if (edit.op === "replace") {
            if (edit.pos === undefined) throw new Error(`edit ${index + 1}: replace needs pos.`);
            return { op: "replace", pos: parseTag(edit.pos), ...(edit.end === undefined ? {} : { end: parseTag(edit.end) }), lines: edit.lines };
          }
          if (edit.end !== undefined) throw new Error(`edit ${index + 1}: only replace takes end.`);
          return { op: edit.op, ...(edit.pos === undefined ? {} : { pos: parseTag(edit.pos) }), lines: edit.lines };
        });
      } catch (error) {
        return text(scrub(error instanceof Error ? error.message : String(error)), true);
      }
      const opened = await open(args.path, "Edit");
      if (typeof opened === "string") return text(opened, true);
      let applied: ReturnType<typeof applyHashlineEdits>;
      try {
        applied = applyHashlineEdits(opened.content, edits);
      } catch (error) {
        // A stale tag (HashlineMismatchError), a bad range or an overlap: nothing was written.
        if (!(error instanceof Error)) throw error;
        return text(scrub(error.message), true);
      }
      const next = (opened.bom ? BOM : "") + applied.content;
      const refusal = toolNotesRefusal(deps.scope, { path: opened.absolute, content: next })
        ?? personaCapRefusal(deps.scope, opened.absolute, next);
      if (refusal !== undefined) return text(refusal, true);
      // Atomic on the real path, so a symlink inside the run directory stays a link and the file keeps its mode.
      const temporary = `${opened.real}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
      try {
        writeFileSync(temporary, next);
        chmodSync(temporary, opened.mode);
        renameSync(temporary, opened.real);
      } catch (error) {
        rmSync(temporary, { force: true });
        throw error;
      }
      await recordUse(opened.absolute, "write");
      const lines = linesOf(applied.content);
      const rel = scrub(opened.rel);
      if (applied.firstChangedLine === undefined) return text(`Edited ${rel}: ${applied.changedLines} line(s) changed; the file is now empty.`);
      const from = Math.max(1, applied.firstChangedLine - AFTER_CONTEXT);
      const to = Math.min(lines.length, applied.firstChangedLine + AFTER_CONTEXT);
      return text(`Edited ${rel}: ${applied.changedLines} line(s) changed, ${lines.length} lines now. Updated tags at the first change:\n${tagged(lines, from, to)}`);
    },
  });

  return [hashlineRead, hashlineEdit] as ToolRegistration[];
}
