// `homeagent config list|get|set|unset` for the persisted environment (s-cli-2, docs/config-cli-design.md
// sections 2 and 4): the keys of env.json. A secret is typed at a no-echo prompt or piped with
// `--stdin`, never taken from argv (shell history, `ps`); the CLI shows only its state, never a value.
import { REQUIRED_KEYS } from "../config/env-keys";
import { loadEnvFile, PERSISTED_KEYS, resolveKey, saveEnvFile, SECRET_KEYS } from "../config/env-store";
import { homeDir } from "../config/store";
import { omnivoiceUrlProblem } from "../voice/tts-omnivoice";
import type { CliIo } from "./config-cli";
import { groupLines, type ListField } from "./list-format";

type Env = Record<string, string | undefined>;

/** The terminal reads of an env command; the real entry supplies them, tests pass fakes. */
export type EnvIo = CliIo & {
  /** A line typed without echo (a TTY); undefined when there is no TTY. */
  readSecret?: (prompt: string) => Promise<string>;
  /** All of stdin (for `--stdin`). */
  readStdin?: () => Promise<string>;
};

export const isEnvKey = (name: string): boolean => PERSISTED_KEYS.includes(name);
const isSecret = (key: string): boolean => SECRET_KEYS.includes(key);
export const NEXT_START = "applies on the next gateway start (restart it by hand)";

/** `set (env)` when a shell variable wins, `set (file)`, `shadowed` when both hold a value, or `unset`. */
export function keyState(key: string, shell: Env, file: Record<string, string>): string {
  const inShell = (shell[key] ?? "") !== "";
  const inFile = (file[key] ?? "") !== "";
  if (inShell && inFile) return "shadowed (the shell variable wins over env.json)";
  return inShell ? "set (env)" : inFile ? "set (file)" : "unset";
}

/** The `env` group of `config list`, in the same columns; a secret shows its state only. */
export function envLines(shell: Env, color = false): string[] {
  const file = loadEnvFile(homeDir(shell));
  const fields = PERSISTED_KEYS.map((key): ListField => {
    const value = resolveKey(key, shell, file);
    const shown = isSecret(key) || value === undefined ? [] : [value];
    return { path: key, values: shown, state: keyState(key, shell, file) };
  });
  return groupLines("env (env.json; a shell variable wins)", fields, color);
}

export function getEnvKey(key: string, io: CliIo, shell: Env): number {
  const file = loadEnvFile(homeDir(shell));
  const value = resolveKey(key, shell, file);
  io.out(isSecret(key) || value === undefined ? keyState(key, shell, file) : JSON.stringify(value));
  return 0;
}

/** Sets an env.json key from `[value]`, `--stdin`, or `readSecret`, confirming secret overwrites. */
export async function setEnvKey(
  key: string,
  options: { value?: string; yes?: boolean; stdin?: boolean },
  io: EnvIo,
  shell: Env,
): Promise<number> {
  const { value: rawValue, yes = false, stdin = false } = options;
  if (isSecret(key) && rawValue !== undefined) {
    io.err(`a secret is not taken from the command line; use \`config set ${key} --stdin\` or type it at the prompt`);
    return 1;
  }
  let value: string | undefined = rawValue;
  if (value === undefined) {
    if (stdin) value = (await io.readStdin?.())?.replace(/\r?\n$/, "");
    else value = await io.readSecret?.(key);
  }
  if (value === undefined || value === "") {
    io.err(`no value for ${key}: use --stdin or run in a terminal`);
    return 1;
  }
  // An endpoint the gateway would refuse is refused here, before env.json changes (k-omnivoice-url-1).
  const problem = key === "OMNIVOICE_URL" ? omnivoiceUrlProblem(value) : undefined;
  if (problem !== undefined) {
    io.err(problem);
    return 1;
  }
  const home = homeDir(shell);
  const file = loadEnvFile(home);
  if (isSecret(key) && file[key] !== undefined && !yes && !(await io.confirm(`security risk — replace the saved ${key}?`))) {
    io.out("not changed");
    return 0;
  }
  saveEnvFile({ ...file, [key]: value }, home);
  const shadow = (shell[key] ?? "") !== "" ? " (a shell variable of the same name still wins)" : "";
  io.out(`set ${key}: ${NEXT_START}${shadow}`);
  return 0;
}

/** Removes a key from env.json, confirming when a required key is removed without `--yes`. */
export async function unsetEnvKey(
  key: string,
  options: { yes?: boolean },
  io: CliIo,
  shell: Env,
): Promise<number> {
  const home = homeDir(shell);
  const { [key]: removed, ...others } = loadEnvFile(home);
  if (removed === undefined) {
    io.out(`${key} was not set in env.json`);
    return 0;
  }
  // A required key has no default: without it the next start exits, so it asks first (`--yes` answers).
  if (
    (REQUIRED_KEYS as readonly string[]).includes(key) &&
    !options.yes &&
    !(await io.confirm(`required key — remove ${key}? The next gateway start will fail without it.`))
  ) {
    io.out("not changed");
    return 0;
  }
  saveEnvFile(others, home);
  io.out(`unset ${key}: ${NEXT_START}`);
  return 0;
}
