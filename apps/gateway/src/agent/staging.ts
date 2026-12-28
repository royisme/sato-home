// Isolated staging workspace creation and cleanup for proactive tasks (k-proactive-1):
// creates `<root>/staging/<taskId>` asynchronously outside SQLite transactions — a detached git
// worktree when the target is itself a git repository root, or a baseline-manifest file copy for
// non-git directories and git subdirectories (reporting skipped entries >10 MB, symlinks, >6 levels
// or excluded directories) — and tears down temporary slots when a proposal settles or expires.
//
// Callers: `agent/staging-apply.ts`, `agent/proposals.ts`, `agent/tasks.ts`, tests.

import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, realpathSync, rmSync } from "node:fs";
import { chmod, lstat, mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { writeAtomic } from "../config/store";

const execFileAsync = promisify(execFile);

/** Single regular file limit during initial tree staging; larger files are left untouched and reported. */
export const MAX_STAGED_FILE_BYTES = 10 * 1024 * 1024;

/** Maximum total bytes copied for one non-git staging tree so large workspaces never stall the host. */
export const MAX_STAGED_TREE_BYTES = 64 * 1024 * 1024;

/** Maximum regular file count copied for one non-git staging tree. */
export const MAX_STAGED_FILES = 4_000;

/** Maximum directory nesting depth copied into staging; deeper entries are left untouched and reported. */
const MAX_COPY_DEPTH = 6;

export const SKIP_COPY_DIRS = new Set([".git", "node_modules", "staging", ".local", "dist"]);

export type SkippedEntry = { path: string; reason: string };

export type BaselineFile = { sha256: string; size: number; mode: number };

export type StagingManifest = {
  version: 1;
  targetDir: string;
  baseline: Record<string, BaselineFile>;
  skipped: SkippedEntry[];
};

export type StagingInfo = {
  stagingDir: string;
  targetDir: string;
  gitRepoTop?: string;
  worktreeRoot?: string;
  skipped?: SkippedEntry[];
};

export type StagingTreeLimits = {
  maxFileBytes?: number;
  maxTreeBytes?: number;
  maxFiles?: number;
};

export const isInsideRoot = (baseReal: string, candidateReal: string): boolean =>
  candidateReal === baseReal || candidateReal.startsWith(baseReal.endsWith(sep) ? baseReal : `${baseReal}${sep}`);

export const sha256Hex = (buf: Buffer): string => createHash("sha256").update(buf).digest("hex");

export const slotRootOf = (rootReal: string, stagingDir: string): string | undefined => {
  const stagingBase = join(rootReal, "staging");
  const resolvedStaging = resolve(stagingDir);
  if (!isInsideRoot(stagingBase, resolvedStaging) || resolvedStaging === stagingBase) return undefined;
  const first = relative(stagingBase, resolvedStaging).split(sep)[0];
  return first === undefined || first === "" ? undefined : join(stagingBase, first);
};

export const manifestPathOf = (slotRoot: string): string => `${slotRoot}.manifest.json`;

export function gitTopInsideRoot(cwd: string, rootReal: string): string | undefined {
  try {
    const out = execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (out === "") return undefined;
    const topReal = realpathSync(out);
    return isInsideRoot(rootReal, topReal) ? topReal : undefined;
  } catch {
    return undefined;
  }
}

async function gitTopInsideRootAsync(cwd: string, rootReal: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      timeout: 5_000,
    });
    const out = stdout.trim();
    if (out === "") return undefined;
    const topReal = await realpath(out);
    return isInsideRoot(rootReal, topReal) ? topReal : undefined;
  } catch {
    return undefined;
  }
}

type ScannedTree = {
  files: { relPath: string; mode: number }[];
  skipped: SkippedEntry[];
};

async function scanTargetTree(
  targetReal: string,
  limits?: StagingTreeLimits,
): Promise<ScannedTree | { refused: string }> {
  const maxFileBytes = limits?.maxFileBytes ?? MAX_STAGED_FILE_BYTES;
  const maxTreeBytes = limits?.maxTreeBytes ?? MAX_STAGED_TREE_BYTES;
  const maxFiles = limits?.maxFiles ?? MAX_STAGED_FILES;
  const files: { relPath: string; mode: number }[] = [];
  const skipped: SkippedEntry[] = [];
  let totalBytes = 0;

  const walk = async (dir: string, depth: number): Promise<{ refused: string } | undefined> => {
    const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = join(dir, entry.name);
      const rel = relative(targetReal, full);
      if (SKIP_COPY_DIRS.has(entry.name)) {
        skipped.push({ path: rel, reason: "excluded directory" });
        continue;
      }
      const st = await lstat(full);
      if (st.isSymbolicLink()) {
        skipped.push({ path: rel, reason: "symlink" });
        continue;
      }
      if (depth > MAX_COPY_DEPTH) {
        skipped.push({ path: rel, reason: `too deep (>${MAX_COPY_DEPTH} levels)` });
        continue;
      }
      if (st.isDirectory()) {
        const err = await walk(full, depth + 1);
        if (err !== undefined) return err;
        continue;
      }
      if (!st.isFile()) {
        skipped.push({ path: rel, reason: "special file" });
        continue;
      }
      if (st.size > maxFileBytes) {
        skipped.push({ path: rel, reason: "over 10 MB" });
        continue;
      }
      files.push({ relPath: rel, mode: st.mode & 0o777 });
      totalBytes += st.size;
      if (files.length > maxFiles) {
        return {
          refused: `isolated staging refused: target directory has more than ${maxFiles} files; pass a smaller subdirectory in cwd.`,
        };
      }
      if (totalBytes > maxTreeBytes) {
        const limitMb = Math.max(1, Math.round(maxTreeBytes / (1024 * 1024)));
        return {
          refused: `isolated staging refused: target directory exceeds ${limitMb} MB; pass a smaller subdirectory in cwd.`,
        };
      }
    }
    return undefined;
  };

  const refusal = await walk(targetReal, 0);
  if (refusal !== undefined) return refusal;
  return { files, skipped };
}

/** Creates an isolated staging git worktree (repo root) or baseline-tracked copy under `<root>/staging/<taskId>`. */
export async function prepareTaskStaging(
  root: string,
  targetCwd: string,
  taskId: string,
  limits?: StagingTreeLimits,
): Promise<StagingInfo | { refused: string }> {
  await mkdir(root, { recursive: true });
  const rootReal = await realpath(root);
  const stagingBase = join(rootReal, "staging");
  if (existsSync(stagingBase) && (await lstat(stagingBase)).isSymbolicLink()) {
    return { refused: "staging root is a symbolic link." };
  }
  await mkdir(stagingBase, { recursive: true });
  const targetReal = await realpath(targetCwd);
  if (!isInsideRoot(rootReal, targetReal)) {
    return { refused: "target directory is outside the run directory." };
  }
  const slotRoot = join(stagingBase, taskId);
  const manifestPath = manifestPathOf(slotRoot);
  await rm(slotRoot, { recursive: true, force: true });
  await rm(manifestPath, { force: true });

  // Only a target that is itself the git repository root uses a detached git worktree; non-git
  // folders and git subdirectories use the baseline-manifest incremental copy path.
  const gitTop = await gitTopInsideRootAsync(targetReal, rootReal);
  if (gitTop === targetReal) {
    try {
      await execFileAsync("git", ["-C", gitTop, "worktree", "add", "--detach", slotRoot, "HEAD"], {
        encoding: "utf8",
        timeout: 10_000,
      });
      return { stagingDir: slotRoot, targetDir: targetReal, gitRepoTop: gitTop, worktreeRoot: slotRoot };
    } catch {
      await rm(slotRoot, { recursive: true, force: true });
    }
  }

  const scanned = await scanTargetTree(targetReal, limits);
  if ("refused" in scanned) return scanned;

  const maxTreeBytes = limits?.maxTreeBytes ?? MAX_STAGED_TREE_BYTES;
  const baseline: Record<string, BaselineFile> = {};
  let copiedBytes = 0;
  try {
    await mkdir(slotRoot, { recursive: true });
    for (const item of scanned.files) {
      const bytes = await readFile(join(targetReal, item.relPath));
      copiedBytes += bytes.byteLength;
      if (copiedBytes > maxTreeBytes) {
        await rm(slotRoot, { recursive: true, force: true });
        const limitMb = Math.max(1, Math.round(maxTreeBytes / (1024 * 1024)));
        return {
          refused: `isolated staging refused: target directory exceeds ${limitMb} MB; pass a smaller subdirectory in cwd.`,
        };
      }
      const dst = join(slotRoot, item.relPath);
      await mkdir(dirname(dst), { recursive: true });
      const mode = item.mode || 0o644;
      await writeFile(dst, bytes, { mode });
      await chmod(dst, mode);
      baseline[item.relPath] = { sha256: sha256Hex(bytes), size: bytes.byteLength, mode };
    }
    const manifest: StagingManifest = {
      version: 1,
      targetDir: targetReal,
      baseline,
      skipped: scanned.skipped,
    };
    writeAtomic(manifestPath, JSON.stringify(manifest));
    return { stagingDir: slotRoot, targetDir: targetReal, skipped: scanned.skipped };
  } catch (error) {
    await rm(slotRoot, { recursive: true, force: true });
    await rm(manifestPath, { force: true });
    return { refused: `isolated staging failed: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/** Safely tears down a staging git worktree, plain directory and baseline manifest under `<root>/staging/`. */
export function cleanupStagingPath(root: string, stagingDir: string | null, targetDir: string | null): void {
  if (stagingDir === null || stagingDir === "") return;
  try {
    if (!existsSync(root)) return;
    const rootReal = realpathSync(root);
    const slotRoot = slotRootOf(rootReal, stagingDir);
    if (slotRoot === undefined) return;
    if (targetDir !== null && existsSync(targetDir)) {
      const gitTop = gitTopInsideRoot(targetDir, rootReal);
      if (gitTop !== undefined) {
        try {
          execFileSync("git", ["-C", gitTop, "worktree", "remove", "--force", slotRoot], {
            timeout: 10_000,
            stdio: "ignore",
          });
        } catch {
          // Directory removal below cleans any remaining files.
        }
      }
    }
    rmSync(slotRoot, { recursive: true, force: true });
    rmSync(manifestPathOf(slotRoot), { force: true });
  } catch {
    // Cleanup errors never fail the caller.
  }
}
