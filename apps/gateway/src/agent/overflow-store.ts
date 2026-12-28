// Where a tool's oversized output goes (k-webtools-1): `<root>/.overflow/<sha256-16>.<ext>`, inside
// the agent's run directory, so the brain's `read` can open it (a page saved under the OS temp
// directory was outside `runDir` and refused). Text is scrubbed before it is written and the name
// is the hash of the scrubbed text (D7, D8); the oldest files go once the store holds more than
// `maxFiles` files or `maxBytes` bytes. Caller: `agent/web-tools.ts`, wired in `wiring/tasks.ts`.
// A test passes a temp root.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync, utimesSync } from "node:fs";
import { join, relative } from "node:path";
import { scrubSecrets } from "./memory";
import { writeAtomic } from "../config/store";

export type OverflowSaved = { path: string; relativePath: string; bytes: number; lines: number };
export type OverflowStore = { save(text: string, ext?: string): OverflowSaved };

/** The store's own directory under the root. */
const OVERFLOW_DIR = ".overflow";

export function createOverflowStore(options: {
  root: string;
  maxFiles?: number;
  maxBytes?: number;
  /** The live secret values to scrub; absent, only the scrubber's patterns would apply, so nothing is scrubbed. */
  envValues?: () => readonly string[];
}): OverflowStore {
  const maxFiles = options.maxFiles ?? 200;
  const maxBytes = options.maxBytes ?? 100 * 1024 * 1024;
  const dir = join(options.root, OVERFLOW_DIR);

  // Best effort (E3): a failed cleanup never fails the save that triggered it.
  const evict = (keep: string) => {
    try {
      const files = readdirSync(dir)
        .filter((name) => !name.endsWith(".tmp"))
        .map((name) => ({ path: join(dir, name), stat: statSync(join(dir, name)) }))
        .sort((a, b) => a.stat.mtimeMs - b.stat.mtimeMs);
      let count = files.length;
      let bytes = files.reduce((sum, file) => sum + file.stat.size, 0);
      for (const file of files) {
        if (count <= maxFiles && bytes <= maxBytes) break;
        if (file.path === keep) continue;
        unlinkSync(file.path);
        count -= 1;
        bytes -= file.stat.size;
      }
    } catch {
      // The store only grows until the next save's cleanup succeeds.
    }
  };

  return {
    save(text, ext = "md") {
      const clean = options.envValues === undefined ? text : scrubSecrets(text, options.envValues());
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const path = join(dir, `${createHash("sha256").update(clean).digest("hex").slice(0, 16)}.${ext}`);
      if (existsSync(path)) {
        const now = new Date();
        utimesSync(path, now, now);
      } else writeAtomic(path, clean);
      evict(path);
      return { path, relativePath: relative(options.root, path), bytes: Buffer.byteLength(clean), lines: clean.split("\n").length };
    },
  };
}
