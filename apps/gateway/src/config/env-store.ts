// The persisted environment (s-env-1, docs/config-cli-design.md): `~/.homeagent/env.json` holds the
// ENV_KEYS values and the device-only Wi-Fi keys. It is written only by the CLI, the same way
// `store.ts` writes config.json (mode 600, atomic, five backups, repair). A value never reaches a
// thrown message or a log line from this module. Precedence: a non-blank shell variable, then the
// file; a key with neither is absent and the code default applies.
import { existsSync, readdirSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { ENV_KEYS, type EnvKey } from "./env-keys";
import { homeDir, writeAtomic } from "./store";

type Env = Record<string, string | undefined>;

/** Keys only `device provision` reads; the server never sees them. */
export const DEVICE_ONLY_KEYS = ["HOMEAGENT_WIFI_SSID", "HOMEAGENT_WIFI_PASS"] as const;
export const PERSISTED_KEYS: readonly string[] = [...ENV_KEYS, ...DEVICE_ONLY_KEYS];
/** The keys whose value is never shown. */
export const SECRET_KEYS: readonly string[] = [
  "GEMINI_API_KEY",
  "FISH_AUDIO_API_KEY",
  "ELEVENLABS_API_KEY",
  "OMNIVOICE_API_KEY",
  "TELEGRAM_BOT_TOKEN",
  "HOMEAGENT_WIFI_PASS",
  "LIVEKIT_API_KEY",
  "LIVEKIT_API_SECRET",
  "HOMEAGENT_WEB_PASSWORD",
  "DISCORD_BOT_TOKEN",
  "HOMEAGENT_RELAY_TOKEN",
  "TAVILY_API_KEY",
  "BRAVE_API_KEY",
  "EXA_API_KEY",
];

const BACKUPS_KEPT = 5;
const filePath = (home: string) => join(home, "env.json");
const backupFile = (home: string, n: number) => join(home, "backups", `env-${n}.json`);

/** The file's values when it reads and every entry is a known key with a string value; else undefined. */
function readChecked(file: string): Record<string, string> | undefined {
  try {
    const json: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (typeof json !== "object" || json === null || Array.isArray(json)) return undefined;
    const entries = Object.entries(json);
    if (!entries.every(([key, value]) => PERSISTED_KEYS.includes(key) && typeof value === "string")) return undefined;
    return Object.fromEntries(entries) as Record<string, string>;
  } catch {
    return undefined;
  }
}

const backupNumbers = (home: string): number[] =>
  existsSync(join(home, "backups"))
    ? readdirSync(join(home, "backups"))
        .flatMap((name) => /^env-(\d+)\.json$/.exec(name)?.[1] ?? [])
        .map(Number)
        .sort((a, b) => b - a)
    : [];

/**
 * The persisted values. A missing file is `{}`. A broken one is repaired once: the newest backup that
 * reads, else `{}`; the broken file is kept as `env.broken.json`.
 */
export function loadEnvFile(home: string = homeDir()): Record<string, string> {
  const file = filePath(home);
  if (!existsSync(file)) return {};
  const values = readChecked(file);
  if (values !== undefined) return values;
  const fromBackup = backupNumbers(home).map((n) => readChecked(backupFile(home, n))).find((found) => found !== undefined);
  renameSync(file, join(home, "env.broken.json"));
  const repaired = fromBackup ?? {};
  writeAtomic(file, `${JSON.stringify(repaired, null, 2)}\n`);
  return repaired;
}

/** Writes the whole set (unknown keys refused without naming a value) and rotates the backups. */
export function saveEnvFile(values: Record<string, string>, home: string = homeDir()): void {
  for (const [key, value] of Object.entries(values)) {
    if (!PERSISTED_KEYS.includes(key)) throw new Error(`not a persisted key: ${key}`);
    if (typeof value !== "string") throw new Error(`the value of ${key} must be a string`);
  }
  const text = `${JSON.stringify(values, null, 2)}\n`;
  writeAtomic(filePath(home), text);
  const numbers = backupNumbers(home);
  writeAtomic(backupFile(home, (numbers[0] ?? 0) + 1), text);
  for (const old of numbers.slice(BACKUPS_KEPT - 1)) unlinkSync(backupFile(home, old));
}

/** One key: a non-blank shell variable, else a non-blank file value, else undefined. */
export function resolveKey(key: string, shell: Env = process.env, file?: Record<string, string>): string | undefined {
  const fromShell = shell[key];
  if (fromShell !== undefined && fromShell !== "") return fromShell;
  const fromFile = (file ?? loadEnvFile(homeDir(shell)))[key];
  return fromFile !== undefined && fromFile !== "" ? fromFile : undefined;
}

/** The allowlisted server values; a key with neither a shell variable nor a file value stays absent. */
export function resolveEnv(shell: Env = process.env): Partial<Record<EnvKey, string>> {
  const file = loadEnvFile(homeDir(shell));
  return Object.fromEntries(
    ENV_KEYS.flatMap((key) => {
      const value = resolveKey(key, shell, file);
      return value === undefined ? [] : [[key, value] as const];
    }),
  );
}
