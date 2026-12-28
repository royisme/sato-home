// Diff snapshotting and conflict-checked incremental apply for isolated staging workspaces (k-proactive-1):
// computes deterministic sha256 digests over baseline-manifest deltas (added, edited, deleted, plus
// reported skipped entries) or detached git worktree patches, and applies changes atomically only when
// no touched target file moved since staging was created.
//
// Callers: `agent/proposals.ts`, tests.

import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import {
  gitTopInsideRoot,
  isInsideRoot,
  manifestPathOf,
  sha256Hex,
  SKIP_COPY_DIRS,
  slotRootOf,
  type BaselineFile,
  type StagingManifest,
} from "./staging";

export type DiffSnapshot = { preview: string; hash: string; patch?: Buffer };

type ManifestDelta = {
  manifest: StagingManifest;
  staged: Record<string, BaselineFile>;
  added: string[];
  edited: string[];
  deleted: string[];
  unsupported: string[];
  hash: string;
  preview: string;
};

function readManifest(rootReal: string, stagingDir: string): StagingManifest | undefined {
  const slotRoot = slotRootOf(rootReal, stagingDir);
  if (slotRoot === undefined) return undefined;
  const path = manifestPathOf(slotRoot);
  if (!existsSync(path)) return undefined;
  const parsed = JSON.parse(readFileSync(path, "utf8")) as StagingManifest;
  return parsed.version === 1 ? parsed : undefined;
}

function computeManifestDelta(stagingDir: string, manifest: StagingManifest): ManifestDelta {
  const staged: Record<string, BaselineFile> = {};
  const unsupported: string[] = [];

  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (SKIP_COPY_DIRS.has(entry.name)) continue;
      const full = join(dir, entry.name);
      const rel = relative(stagingDir, full);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        unsupported.push(`${rel} (symlink)`);
        continue;
      }
      if (st.isDirectory()) walk(full);
      else if (st.isFile()) {
        const buf = readFileSync(full);
        staged[rel] = { sha256: sha256Hex(buf), size: buf.byteLength, mode: st.mode & 0o777 };
      } else {
        unsupported.push(`${rel} (special file)`);
      }
    }
  };
  if (existsSync(stagingDir)) walk(stagingDir);

  const added = Object.keys(staged).filter((rel) => !(rel in manifest.baseline)).sort();
  const edited = Object.keys(staged)
    .filter((rel) => rel in manifest.baseline && (
      staged[rel]!.sha256 !== manifest.baseline[rel]!.sha256 ||
      staged[rel]!.mode !== manifest.baseline[rel]!.mode
    ))
    .sort();
  const deleted = Object.keys(manifest.baseline).filter((rel) => !(rel in staged)).sort();

  const digestPayload = JSON.stringify({
    added: added.map((p) => [p, staged[p]!.sha256, staged[p]!.mode]),
    edited: edited.map((p) => [p, manifest.baseline[p]!.sha256, staged[p]!.sha256, staged[p]!.mode]),
    deleted: deleted.map((p) => [p, manifest.baseline[p]!.sha256]),
    unsupported,
  });
  const hash = createHash("sha256").update(digestPayload).digest("hex");

  const totalChanged = added.length + edited.length + deleted.length;
  const listed = [
    ...added.map((p) => `+${p}`),
    ...edited.map((p) => `~${p}`),
    ...deleted.map((p) => `-${p}`),
  ];
  const changeText = totalChanged === 0
    ? "(no file changes)"
    : `+${added.length} ~${edited.length} -${deleted.length} file(s): ${listed.slice(0, 12).join(", ")}${listed.length > 12 ? ", …" : ""}`;
  const skippedNote = manifest.skipped.length === 0
    ? ""
    : `; not staged (untouched): ${manifest.skipped.map((s) => `${s.path} (${s.reason})`).join(", ")}`;
  const unsupportedNote = unsupported.length === 0
    ? ""
    : `; unsupported in staging: ${unsupported.join(", ")}`;
  return {
    manifest,
    staged,
    added,
    edited,
    deleted,
    unsupported,
    hash,
    preview: `${changeText}${skippedNote}${unsupportedNote}`,
  };
}

/** Computes a human-readable diff preview and sha256 digest over staged changes. */
export function snapshotStaging(root: string, stagingDir: string, targetDir: string): DiffSnapshot {
  const rootReal = realpathSync(root);
  const manifest = readManifest(rootReal, stagingDir);
  if (manifest !== undefined) {
    const delta = computeManifestDelta(stagingDir, manifest);
    return { preview: delta.preview, hash: delta.hash };
  }
  const gitTop = existsSync(targetDir) ? gitTopInsideRoot(targetDir, rootReal) : undefined;
  if (gitTop !== undefined && existsSync(join(stagingDir, ".git"))) {
    execFileSync("git", ["-C", stagingDir, "add", "-N", "."], { timeout: 5_000, stdio: "ignore" });
    const stat = execFileSync("git", ["-C", stagingDir, "diff", "--stat", "HEAD"], {
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const patch = execFileSync("git", ["-C", stagingDir, "diff", "--binary", "HEAD"], {
      timeout: 10_000,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const hash = sha256Hex(patch);
    return { preview: stat === "" ? "(no file changes)" : stat.slice(0, 600), hash, patch };
  }
  return { preview: "(missing staging baseline)", hash: "missing-baseline" };
}

function lexicalExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function currentRegularFileHash(path: string): string | undefined {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink() || !st.isFile()) return undefined;
    return sha256Hex(readFileSync(path));
  } catch {
    return undefined;
  }
}

function hasNonDirectoryParent(targetDir: string, dstPath: string): boolean {
  let cur = dirname(dstPath);
  const stop = resolve(targetDir);
  while (cur !== stop && isInsideRoot(stop, cur)) {
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) return true;
    } catch {
      // Missing parent directories will be created cleanly during apply.
    }
    const next = dirname(cur);
    if (next === cur) break;
    cur = next;
  }
  return false;
}

/** Verifies digest + target conflict safety, then applies staged changes atomically or refuses with changed paths. */
export function applyStagingToTarget(
  root: string,
  stagingDir: string,
  targetDir: string,
  expectedHash: string | undefined,
): { ok: true; log: string } | { ok: false; log: string } {
  const rootReal = realpathSync(root);
  const manifest = readManifest(rootReal, stagingDir);
  if (manifest !== undefined) {
    const delta = computeManifestDelta(stagingDir, manifest);
    if (expectedHash !== undefined && expectedHash !== "none" && delta.hash !== expectedHash) {
      return { ok: false, log: "refused: staged files changed after the proposal digest was computed." };
    }
    if (delta.unsupported.length > 0) {
      return {
        ok: false,
        log: `refused: staging contains unsupported entries (${delta.unsupported.join(", ")}); nothing was applied.`,
      };
    }
    const conflicts: string[] = [];
    for (const rel of delta.added) {
      const dst = join(targetDir, rel);
      if (lexicalExists(dst) || hasNonDirectoryParent(targetDir, dst)) conflicts.push(rel);
    }
    for (const rel of delta.edited) {
      const curHash = currentRegularFileHash(join(targetDir, rel));
      if (curHash !== manifest.baseline[rel]!.sha256) conflicts.push(rel);
    }
    for (const rel of delta.deleted) {
      const curHash = currentRegularFileHash(join(targetDir, rel));
      if (curHash !== manifest.baseline[rel]!.sha256) conflicts.push(rel);
    }
    if (conflicts.length > 0) {
      return {
        ok: false,
        log: `refused: target files changed since staging (${conflicts.join(", ")}); nothing was applied.`,
      };
    }
    if (delta.added.length + delta.edited.length + delta.deleted.length === 0) {
      return { ok: true, log: "no staged file changes to apply." };
    }
    for (const rel of [...delta.added, ...delta.edited]) {
      const src = join(stagingDir, rel);
      const dst = join(targetDir, rel);
      const bytes = readFileSync(src);
      const mode = delta.staged[rel]!.mode || 0o644;
      mkdirSync(dirname(dst), { recursive: true });
      const tmp = join(dirname(dst), `.ha-apply-${randomUUID()}.tmp`);
      writeFileSync(tmp, bytes, { mode });
      chmodSync(tmp, mode);
      renameSync(tmp, dst);
    }
    for (const rel of delta.deleted) {
      unlinkSync(join(targetDir, rel));
    }
    return {
      ok: true,
      log: `applied staged changes (+${delta.added.length} ~${delta.edited.length} -${delta.deleted.length} files).`,
    };
  }

  const current = snapshotStaging(root, stagingDir, targetDir);
  if (expectedHash !== undefined && expectedHash !== "none" && current.hash !== expectedHash) {
    return { ok: false, log: "refused: staged files changed after the proposal digest was computed." };
  }
  if (current.patch === undefined) {
    return { ok: false, log: "refused: staging baseline manifest is missing; nothing was applied." };
  }
  if (current.patch.byteLength === 0) {
    return { ok: true, log: "no git file diff to apply." };
  }
  const gitTop = gitTopInsideRoot(targetDir, rootReal) ?? targetDir;
  const check = spawnSync("git", ["-C", gitTop, "apply", "--check", "--binary"], {
    input: current.patch,
    timeout: 10_000,
  });
  if (check.status !== 0) {
    return {
      ok: false,
      log: `git apply --check failed: ${(check.stderr?.toString("utf8") ?? "").trim().slice(0, 400)}`,
    };
  }
  const app = spawnSync("git", ["-C", gitTop, "apply", "--binary"], {
    input: current.patch,
    timeout: 10_000,
  });
  if (app.status !== 0) {
    return {
      ok: false,
      log: `git apply failed: ${(app.stderr?.toString("utf8") ?? "").trim().slice(0, 400)}`,
    };
  }
  return { ok: true, log: "staged git patch applied cleanly." };
}
