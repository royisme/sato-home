// The owner's shared-key store (k-secret-2): `~/.homeagent/shared-keys.json` holds name -> value
// entries that `homeagent key` writes and `run_feature` injects into the feature program's
// environment. Being in the file is the share: there is no second list and no backup file.
// Callers: `cli/key-cli.ts`, `agent/memory.ts`, `ops/prompt-record.ts`, `run.ts`.
// Tests pass a temp `home` directory.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { KEPT_ENV } from "../executor/pi-env";
import { homeDir, writeAtomic } from "./store";

/**
 * Shortest key value safe to share or scan for: a shorter string matches ordinary words and cannot
 * be reliably found and replaced in a program's output.
 */
export const SECRET_VALUE_MIN = 8;

/** Valid env-style key name (1-64 chars, A-Z start); rejects lowercase, spaces, empty or >64 chars. */
const KEY_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;

const filePath = (home: string) => join(home, "shared-keys.json");

/**
 * Returns `undefined` when `name` may be shared, else one sentence naming the rule it breaks. A
 * name the host also uses (for example `OMNIVOICE_API_KEY`) is valid; `KEPT_ENV` names are not.
 */
export function sharedKeyNameProblem(name: string): string | undefined {
  if (KEPT_ENV.includes(name)) {
    return `"${name}" is a host runtime variable (${KEPT_ENV.join(", ")}) and cannot be shared.`;
  }
  if (!KEY_NAME.test(name)) {
    return `"${name}" must be 1 to 64 characters, start with A-Z, and contain only A-Z, 0-9 or _.`;
  }
  return undefined;
}

/**
 * Reads `~/.homeagent/shared-keys.json`. Missing gives empty; malformed JSON or an entry failing
 * the name rule or `SECRET_VALUE_MIN` gives `broken: true` and shares nothing, never throwing.
 */
export function loadSharedKeys(home: string = homeDir()): { keys: Record<string, string>; broken: boolean } {
  const file = filePath(home);
  if (!existsSync(file)) return { keys: {}, broken: false };
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { keys: {}, broken: true };
    }
    const entries = Object.entries(parsed);
    const valid = entries.every(
      ([key, value]) =>
        sharedKeyNameProblem(key) === undefined &&
        typeof value === "string" &&
        value.length >= SECRET_VALUE_MIN,
    );
    if (!valid) return { keys: {}, broken: true };
    return { keys: Object.fromEntries(entries), broken: false };
  } catch {
    return { keys: {}, broken: true };
  }
}

/**
 * Atomically writes the shared keys with mode 600 and no backup file (a backup would duplicate
 * secrets on disk). Never names a value in an error.
 */
export function saveSharedKeys(keys: Record<string, string>, home: string = homeDir()): void {
  for (const [key, value] of Object.entries(keys)) {
    const problem = sharedKeyNameProblem(key);
    if (problem !== undefined) throw new Error(problem);
    if (typeof value !== "string" || value.length < SECRET_VALUE_MIN) {
      throw new Error(`Shared key "${key}" must be a string of at least ${SECRET_VALUE_MIN} characters.`);
    }
  }
  writeAtomic(filePath(home), `${JSON.stringify(keys, null, 2)}\n`);
}
