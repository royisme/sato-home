// Native read-only file discovery and content search for the controller brain (k-brainsearch-1): two
// per-turn tools, `glob` and `grep`, so a turn finds files without a bash call. Only
// controller/brain-tools.ts builds them, beside read, write, edit and bash. Every call is fenced: the
// path resolves inside the run directory (its real path too, so a symlink cannot leave it), the shared
// gate judges it as a Read before anything is walked or opened, key-shaped file names are never listed
// or read even with the gate open, and every returned path and snippet is scrubbed when the turn gives
// secret values. A test builds them with a temp root and its own scope.

import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { bool, int, obj, opt, str } from "@earendil-works/pi-schema";
import { recordGuardDecision } from "../agent/friction-facts";
import { scrubSecrets } from "../agent/memory";
import { decide, type Scope } from "../claude/policy";

export type BrainSearchDeps = {
  /** The run directory root: no call may leave it. */
  root: string;
  /** The turn's work directory, where a relative path starts and what output paths are relative to; absent: the root. */
  cwd?: string;
  /** The brain's gate scope (`brainScope`). */
  scope: Scope;
  /** The secret values to scrub from every path and snippet, read at call time; absent: nothing is scrubbed. */
  envValues?: () => readonly string[];
  /** Where a refused call is recorded as a guard row; absent records nothing. */
  database?: SqliteDatabase;
};

/** Directories never walked: version control, dependencies, build output and caches. */
const SKIP_DIRS = new Set([".git", "node_modules", ".next", "dist", "build", ".turbo", ".cache", ".overflow"]);
const GLOB_DEFAULT = 100;
const GLOB_MAX = 500;
const GREP_DEFAULT = 50;
const GREP_MAX = 200;
const LINE_CHARS = 300;
const OUTPUT_CHARS = 24_000;
const FILE_BYTES = 2 * 1024 * 1024;
const BINARY_PROBE = 4096;

/** Whether a file name is key-shaped; such a file is never listed or read, whatever the gate says. */
export function isSensitiveName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === ".env" || lower.startsWith(".env.")
    || lower === "keys.json" || lower === "credentials.json" || lower === ".npmrc" || lower === ".netrc"
    || [".pem", ".key", ".p12", ".pfx"].some((suffix) => lower.endsWith(suffix))
    || lower.startsWith("id_rsa") || lower.startsWith("id_ed25519");
}

/** Whether `path` is `base` or below it, judged on the path text alone. */
export const insideOf = (path: string, base: string): boolean => {
  const rel = relative(base, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

const text = (value: string, isError = false) => ({ ...(isError ? { isError: true } : {}), output: [{ type: "text" as const, text: value }] });

type Target = { absolute: string; directory: boolean };

export function createBrainSearchTools(deps: BrainSearchDeps): ToolRegistration[] {
  const cwd = deps.cwd ?? deps.root;
  const scrub = (value: string): string => (deps.envValues === undefined ? value : scrubSecrets(value, deps.envValues()));
  const display = (absolute: string): string => scrub(relative(cwd, absolute) || ".");
  let realRoot: string | undefined;
  const rootReal = (): string => (realRoot ??= realpathSync(deps.root));

  /** The gate's verdict on one path as a Read; a refusal is recorded and returned as its reason. */
  async function gate(absolute: string): Promise<string | undefined> {
    const verdict = decide("Read", { file_path: absolute }, deps.scope);
    if (verdict.decision === "allow") return undefined;
    if (deps.database !== undefined) {
      await recordGuardDecision(deps.database, { at: Date.now(), source: "brain", decision: verdict.decision, reason: verdict.reason, tool: "Read", input: { file_path: absolute } });
    }
    return verdict.reason;
  }

  /** The fenced target of a `path` argument, or the refusal text. */
  async function fence(path: string | undefined): Promise<Target | string> {
    const absolute = resolve(cwd, path ?? ".");
    if (!insideOf(absolute, deps.root)) return `refused: ${path} is outside the run directory.`;
    let real: string;
    try {
      real = realpathSync(absolute);
    } catch {
      return `not found: ${path ?? "."}`;
    }
    if (!insideOf(real, rootReal())) return `refused: ${path} leaves the run directory through a symlink.`;
    if (isSensitiveName(basename(absolute)) || isSensitiveName(basename(real))) return `refused: ${path} is a key or env file.`;
    const reason = await gate(absolute);
    if (reason !== undefined) return `refused: ${reason}`;
    return { absolute, directory: statSync(real).isDirectory() };
  }

  /** Every file under a directory, relative to it, with skipped directories, key files and escaping symlinks left out. */
  function walk(directory: string): { absolute: string; rel: string }[] {
    const files: { absolute: string; rel: string }[] = [];
    const visit = (dir: string, prefix: string): void => {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const absolute = join(dir, entry.name);
        const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
        if (entry.isDirectory()) {
          if (!SKIP_DIRS.has(entry.name)) visit(absolute, rel);
        } else if (entry.isFile()) {
          if (!isSensitiveName(entry.name)) files.push({ absolute, rel });
        } else if (entry.isSymbolicLink()) {
          // A symlinked file is followed only when its target stays inside the run directory; a symlinked directory is not walked.
          try {
            const real = realpathSync(absolute);
            if (insideOf(real, rootReal()) && !isSensitiveName(basename(real)) && !isSensitiveName(entry.name) && statSync(real).isFile()) files.push({ absolute, rel });
          } catch {
            // A dangling link is no file.
          }
        }
      }
    };
    visit(directory, "");
    return files;
  }

  /** The files a call reads: the one target file, or every file under the target directory. */
  async function filesOf(target: Target): Promise<{ absolute: string; rel: string }[]> {
    const listed = target.directory ? walk(target.absolute) : [{ absolute: target.absolute, rel: basename(target.absolute) }];
    const allowed: { absolute: string; rel: string }[] = [];
    for (const file of listed) {
      if (target.directory && decide("Read", { file_path: file.absolute }, deps.scope).decision !== "allow") continue;
      allowed.push(file);
    }
    return allowed;
  }

  const glob = defineTool({
    name: "glob",
    description: `Find files by name pattern inside the run directory, read-only. The pattern is matched against each file's path relative to \`path\` (default: the work directory), so use \`**/*.ts\` to search every level and \`*.ts\` for the top level only. Skips .git, node_modules, build output, caches and key or env files. Returns paths relative to the work directory, newest modified first, at most \`limit\` (default ${GLOB_DEFAULT}, max ${GLOB_MAX}).`,
    parameters: obj({
      pattern: str({ minLength: 1 }),
      path: opt(str()),
      limit: opt(int({ minimum: 1, maximum: GLOB_MAX })),
    }),
    replay: "safe",
    execute: async (args) => {
      const target = await fence(args.path);
      if (typeof target === "string") return text(target, true);
      if (!target.directory) return text(`refused: ${args.path} is a file, not a directory.`, true);
      const matcher = new Bun.Glob(args.pattern);
      const matches = (await filesOf(target)).filter((file) => matcher.match(file.rel)).map((file) => {
        let mtimeMs = 0;
        try {
          mtimeMs = statSync(file.absolute).mtimeMs;
        } catch {
          // A file gone since the walk sorts last.
        }
        return { path: display(file.absolute), mtimeMs };
      });
      if (matches.length === 0) return text("No files matched.");
      matches.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      const limit = Math.min(args.limit ?? GLOB_DEFAULT, GLOB_MAX);
      const shown = matches.slice(0, limit).map((match) => match.path);
      if (matches.length > limit) shown.push(`[... ${matches.length - limit} more matches truncated]`);
      return text(shown.join("\n"));
    },
  });

  const grep = defineTool({
    name: "grep",
    description: `Search file contents by regular expression inside the run directory, read-only. \`path\` is a file or a directory (default: the work directory, searched recursively); \`glob\` filters file names (a pattern without a slash matches the file name, one with a slash the path relative to \`path\`). \`literal\` treats the pattern as plain text, \`ignoreCase\` ignores case, \`contextLines\` (0-5) adds lines around each match. Skips binary files, files over 2 MB, .git, node_modules, build output, caches and key or env files. Returns \`path:line: text\` lines (context lines as \`path-line- text\`), at most \`maxMatches\` matches (default ${GREP_DEFAULT}, max ${GREP_MAX}).`,
    parameters: obj({
      pattern: str({ minLength: 1 }),
      path: opt(str()),
      glob: opt(str()),
      ignoreCase: opt(bool()),
      literal: opt(bool()),
      maxMatches: opt(int({ minimum: 1, maximum: GREP_MAX })),
      contextLines: opt(int({ minimum: 0, maximum: 5 })),
    }),
    replay: "safe",
    execute: async (args) => {
      const source = args.literal === true ? args.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : args.pattern;
      let regex: RegExp;
      try {
        regex = new RegExp(source, args.ignoreCase === true ? "i" : "");
      } catch (error) {
        return text(`invalid regular expression: ${error instanceof Error ? error.message : String(error)}`, true);
      }
      const target = await fence(args.path);
      if (typeof target === "string") return text(target, true);
      const filter = args.glob === undefined ? undefined : new Bun.Glob(args.glob);
      const byName = args.glob !== undefined && !args.glob.includes("/");
      const maxMatches = Math.min(args.maxMatches ?? GREP_DEFAULT, GREP_MAX);
      const context = args.contextLines ?? 0;
      const out: string[] = [];
      let chars = 0;
      let matched = 0;
      let cut: string | undefined;
      const push = (line: string): boolean => {
        if (chars + line.length + 1 > OUTPUT_CHARS) {
          cut = `[output truncated at ${OUTPUT_CHARS} characters]`;
          return false;
        }
        out.push(line);
        chars += line.length + 1;
        return true;
      };
      const clip = (line: string): string => (line.length > LINE_CHARS ? `${line.slice(0, LINE_CHARS)}…` : line);
      files: for (const file of await filesOf(target)) {
        if (filter !== undefined && !filter.match(byName ? basename(file.rel) : file.rel)) continue;
        let buffer: Buffer;
        try {
          if (statSync(file.absolute).size > FILE_BYTES) continue;
          buffer = readFileSync(file.absolute);
        } catch {
          continue;
        }
        if (buffer.subarray(0, BINARY_PROBE).includes(0)) continue;
        const lines = buffer.toString("utf8").split(/\r?\n/);
        const name = display(file.absolute);
        let last = -1;
        for (let i = 0; i < lines.length; i++) {
          if (!regex.test(lines[i]!)) continue;
          if (matched >= maxMatches) {
            cut = `[match limit ${maxMatches} reached; more matches may exist]`;
            break files;
          }
          matched++;
          const from = Math.max(0, i - context, last + 1);
          if (last >= 0 && from > last + 1 && context > 0 && !push("--")) break files;
          for (let j = from; j <= Math.min(lines.length - 1, i + context); j++) {
            // A later match inside this context window is printed by its own turn of the loop.
            if (j > i && regex.test(lines[j]!)) break;
            const mark = j === i ? ":" : "-";
            if (!push(`${name}${mark}${j + 1}${mark} ${clip(scrub(lines[j]!))}`)) break files;
            last = j;
          }
        }
      }
      if (out.length === 0 && cut === undefined) return text("No matches found.");
      if (cut !== undefined) out.push(cut);
      return text(out.join("\n"));
    },
  });

  return [glob, grep] as ToolRegistration[];
}
