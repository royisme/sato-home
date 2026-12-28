import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { diffValue, getPath, mergeValue, setPath } from "./diff";
import { ConfigSchema, defaultConfig, firstIssuePath, type AppConfig } from "./schema";

type Env = Record<string, string | undefined>;

/** The backups kept: the last good saves. */
const BACKUPS_KEPT = 5;

/** `issue` is the zod path of the first problem of the broken file ("(unreadable)" when it did not parse). */
export type Repaired = { from: "backup" | "defaults"; path: string; issue: string };

/** `~/.homeagent`, or HOMEAGENT_HOME. */
export function homeDir(env: Env = process.env): string {
  const value = env.HOMEAGENT_HOME;
  return value === undefined || value === "" ? join(homedir(), ".homeagent") : value;
}

const configPath = (env: Env) => join(homeDir(env), "config.json");
const backupsDir = (env: Env) => join(homeDir(env), "backups");

/** Temp file in the same directory, unique to this call, mode 600, then a rename over the old file; a failed step removes the temp file. */
export function writeAtomic(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    writeFileSync(temporary, text, { mode: 0o600 });
    chmodSync(temporary, 0o600);
    renameSync(temporary, file);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

const serialise = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

/**
 * The file's overrides: the config minus the schema defaults (s-cfgov-1). Only what the owner set
 * is stored, so a default that changes in the code reaches a gateway whose file never set it.
 */
const overridesOf = (config: AppConfig): Record<string, unknown> =>
  (diffValue(defaultConfig(), config) as Record<string, unknown> | undefined) ?? {};

/** The file's config when it reads, parses and passes the schema; otherwise the first problem's path. */
function readChecked(file: string): { config: AppConfig } | { issue: string } {
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return { issue: "(unreadable)" };
  }
  // The file holds overrides: the defaults fill in everything the owner never set. A file in the
  // old shape (the whole config) merges the same way and loads unchanged.
  const parsed = ConfigSchema.safeParse(mergeValue(defaultConfig(), json));
  return parsed.success ? { config: parsed.data } : { issue: firstIssuePath(parsed.error) };
}

const readValid = (file: string): AppConfig | undefined => {
  const checked = readChecked(file);
  return "config" in checked ? checked.config : undefined;
};

/** Backup numbers on disk, newest (highest) first. */
function backupNumbers(env: Env): number[] {
  if (!existsSync(backupsDir(env))) return [];
  return readdirSync(backupsDir(env))
    .flatMap((name) => /^config-(\d+)\.json$/.exec(name)?.[1] ?? [])
    .map(Number)
    .sort((a, b) => b - a);
}

const backupFile = (env: Env, n: number) => join(backupsDir(env), `config-${n}.json`);

/** Write the saved overrides as the next backup and drop all but the newest five. */
function rotateBackups(env: Env, overrides: Record<string, unknown>): void {
  const numbers = backupNumbers(env);
  writeAtomic(backupFile(env, (numbers[0] ?? 0) + 1), serialise(overrides));
  for (const old of numbers.slice(BACKUPS_KEPT - 1)) unlinkSync(backupFile(env, old));
}

/**
 * The persisted config. A missing file is created empty (the defaults). A valid file is the defaults
 * plus the overrides it holds. An invalid or unreadable one is repaired once: the newest backup that
 * passes the schema, else the defaults; the broken file is kept as `config.broken.json` and
 * `repaired` says what happened (the caller starts in safe mode). The broken file is never edited.
 */
export function loadConfig(env: Env = process.env): { config: AppConfig; repaired?: Repaired } {
  const file = configPath(env);
  if (!existsSync(file)) {
    const config = defaultConfig();
    writeAtomic(file, serialise({}));
    return { config };
  }
  const checked = readChecked(file);
  if ("config" in checked) return { config: checked.config };
  const { issue } = checked;

  const broken = join(homeDir(env), "config.broken.json");
  renameSync(file, broken);
  for (const n of backupNumbers(env)) {
    const restored = readValid(backupFile(env, n));
    if (restored !== undefined) {
      writeAtomic(file, serialise(overridesOf(restored)));
      return { config: restored, repaired: { from: "backup", path: broken, issue } };
    }
  }
  const config = defaultConfig();
  writeAtomic(file, serialise({}));
  return { config, repaired: { from: "defaults", path: broken, issue } };
}

type Patch = { [key: string]: unknown };

/**
 * The persisted config as it is now. `config.ts` puts the loaded object here and `saveConfig`
 * replaces its fields with the saved ones, so a runtime read (the TTS provider per reply) sees
 * the owner's switch without a restart. The fields are replaced, never mutated in place: a zod
 * default is a shared object, and mutating one would change the schema itself.
 */
export const liveConfig: { current?: AppConfig } = {};

type Stamp = { ino: number; mtimeMs: number };

/**
 * The file as the live config last took it: a save by another process changes it. Set only where
 * `liveConfig.current` is set (`saveConfig`, `unsetConfig`, `refreshLiveConfig`), never by `loadConfig`:
 * a load-only caller returns a separate object, and a stamp set there would hide an external save.
 */
let knownStamp: Stamp | undefined;

/** The stamp of `config.json` now, or undefined when it cannot be read. */
function stampOf(env: Env): Stamp | undefined {
  try {
    const { ino, mtimeMs } = statSync(configPath(env));
    return { ino, mtimeMs };
  } catch {
    return undefined;
  }
}

/**
 * Merge the patch into the persisted config, validate the result (a ZodError leaves the file
 * untouched), write the overrides as a diff against the defaults and keep them as the newest
 * backup. The caller applies the change.
 */
export function saveConfig(patch: Patch, env: Env = process.env): AppConfig {
  const merged = ConfigSchema.parse(mergeValue(loadConfig(env).config, patch));
  const overrides = overridesOf(merged);
  writeAtomic(configPath(env), serialise(overrides));
  rotateBackups(env, overrides);
  // The live config keeps up with the file, so a runtime read sees the switch without a restart.
  if (liveConfig.current !== undefined) {
    Object.assign(liveConfig.current, merged);
    knownStamp = stampOf(env);
  }
  return merged;
}

/**
 * Drop the override at a dotted path, so the schema default applies again (s-cfgov-1). The file
 * keeps the other overrides and is written as a diff against the defaults, as a save writes it.
 */
export function unsetConfig(path: string, env: Env = process.env): AppConfig {
  const current = loadConfig(env).config;
  const fallback = getPath(defaultConfig(), path);
  const merged = ConfigSchema.parse(setPath(current, path, fallback));
  const overrides = overridesOf(merged);
  writeAtomic(configPath(env), serialise(overrides));
  rotateBackups(env, overrides);
  if (liveConfig.current !== undefined) {
    Object.assign(liveConfig.current, merged);
    knownStamp = stampOf(env);
  }
  return merged;
}

/**
 * Take a save by another process (the CLI) into the live config: when `config.json` changed since the
 * live config last took it, the valid file is assigned onto the live object, the step `saveConfig`
 * takes. It never repairs (the startup load's job): a missing, unreadable or invalid file keeps the
 * last good values and is read again only after it changes.
 */
export function refreshLiveConfig(env: Env = process.env): void {
  if (liveConfig.current === undefined) return;
  const stamp = stampOf(env);
  if (stamp !== undefined && knownStamp !== undefined && stamp.ino === knownStamp.ino && stamp.mtimeMs === knownStamp.mtimeMs) return;
  knownStamp = stamp;
  if (stamp === undefined) return;
  const fresh = readValid(configPath(env));
  if (fresh !== undefined) Object.assign(liveConfig.current, fresh);
}
