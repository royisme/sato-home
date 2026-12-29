// The literal provider keys of pi's `models.json` (k-scrub-1): the values the host knows are secret
// and removes by value in logs, prompts, memory, deliverables and page routes. It reads the raw
// JSONC file (a leading BOM cut), so a skipped block gives its literal key as a callable one does;
// an empty value, one starting with `!` or holding `$` is not a key, nor is a placeholder that has
// no digit and is under 20 characters (`lm-studio`, `not-needed`). The cache belongs to the resolved
// path and is read again only when `path:dev:ino:size:mtimeMs` changed; a failed stat, read or parse
// of the same file keeps the last good keys and is tried again on the next call. Callers: `agent/memory.ts`
// (`envSecretValues`) and `wiring/base.ts` through it. A test passes a temporary path.

import { readFileSync, statSync } from "node:fs";
import { piModelsPath } from "./pi-models-path";

/** A reader of the literal provider keys at `path` (default: pi's models.json, taken on each call). */
export function createProviderKeys(path?: string): () => readonly string[] {
  let lastFile: string | undefined;
  let stamp: string | undefined;
  let known: string[] = [];
  const read = (): readonly string[] => {
    try {
      const file = path ?? piModelsPath();
      if (file !== lastFile) {
        lastFile = file;
        stamp = undefined;
        known = [];
      }
      const stat = statSync(file);
      const next = `${file}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
      if (next === stamp) return known;
      const text = readFileSync(file, "utf8");
      const raw: unknown = Bun.JSONC.parse(text.startsWith("\uFEFF") ? text.slice(1) : text);
      if (typeof raw !== "object" || raw === null || !("providers" in raw)) return known;
      if (typeof raw.providers !== "object" || raw.providers === null) return known;
      const keys: string[] = [];
      for (const block of Object.values(raw.providers)) {
        if (typeof block !== "object" || block === null || !("apiKey" in block) || typeof block.apiKey !== "string") continue;
        const key = block.apiKey;
        if (key === "" || key.startsWith("!") || key.includes("$")) continue;
        if (!/[0-9]/.test(key) && key.length < 20) continue;
        keys.push(key);
      }
      known = keys;
      stamp = next;
    } catch {
      // A failed read must not discard the last good keys.
    }
    return known;
  };
  return read;
}

/** The one reader of the process's pi models.json. */
export const providerKeys = createProviderKeys();
