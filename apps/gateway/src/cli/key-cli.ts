// `homeagent key list|set|rm` (k-secret-2): the owner's command line for `~/.homeagent/shared-keys.json`.
// Accepts a key value only from a no-echo prompt, `--stdin` or `--from <HOST_KEY>`, never argv,
// and never prints a value. Caller: `cli/main.ts`; tests supply fake `EnvIo` and temp `HOMEAGENT_HOME`.

import { ENV_KEYS } from "../config/env-keys";
import { resolveKey } from "../config/env-store";
import { loadSharedKeys, saveSharedKeys, SECRET_VALUE_MIN, sharedKeyNameProblem } from "../config/shared-keys";
import { homeDir } from "../config/store";
import { NEXT_START, type EnvIo } from "./env-cli";

type Env = Record<string, string | undefined>;

const BROKEN_MESSAGE = "~/.homeagent/shared-keys.json does not read; fix or delete it.";
const SHORT_VALUE_MESSAGE =
  "A shared key is at least 8 characters, because a shorter value cannot be found and replaced in a program's output.";

/** Lists sorted shared key names from shared-keys.json. */
export function listSharedKeysCommand(io: EnvIo, shell: Env = process.env): number {
  const store = loadSharedKeys(homeDir(shell));
  if (store.broken) {
    io.err(BROKEN_MESSAGE);
    return 1;
  }
  const names = Object.keys(store.keys).sort();
  if (names.length === 0) {
    io.out("none");
    return 0;
  }
  for (const name of names) io.out(name);
  return 0;
}

/** Saves a shared key from a hidden prompt, `--stdin`, or `--from <HOST_KEY>`. */
export async function setSharedKeyCommand(
  name: string,
  options: { stdin?: boolean; from?: string },
  io: EnvIo,
  shell: Env = process.env,
): Promise<number> {
  if (options.stdin && options.from !== undefined) {
    io.err("error: use either --stdin or --from <HOST_KEY>, not both");
    return 1;
  }
  if (options.from === "") {
    io.err("error: --from requires a non-empty HOST_KEY");
    return 1;
  }
  const problem = sharedKeyNameProblem(name);
  if (problem !== undefined) {
    io.err(problem);
    return 1;
  }
  const home = homeDir(shell);
  const store = loadSharedKeys(home);
  if (store.broken) {
    io.err(BROKEN_MESSAGE);
    return 1;
  }
  let value: string | undefined;
  if (options.from !== undefined) {
    if (!(ENV_KEYS as readonly string[]).includes(options.from)) {
      io.err(`${options.from} is not in ENV_KEYS.`);
      return 1;
    }
    value = resolveKey(options.from, shell);
    if (value === undefined) {
      io.err(`${options.from} is unset.`);
      return 1;
    }
  } else if (options.stdin) {
    value = (await io.readStdin?.())?.replace(/\r?\n$/, "");
  } else {
    value = await io.readSecret?.(name);
  }
  if (value === undefined) {
    io.err(`no value for ${name}: use --stdin, --from <HOST_KEY> or run in a terminal`);
    return 1;
  }
  if (value.length < SECRET_VALUE_MIN) {
    io.err(SHORT_VALUE_MESSAGE);
    return 1;
  }
  saveSharedKeys({ ...store.keys, [name]: value }, home);
  io.out(`shared ${name}; ${NEXT_START}`);
  return 0;
}

/** Removes a shared key from shared-keys.json. */
export function rmSharedKeyCommand(name: string, io: EnvIo, shell: Env = process.env): number {
  const home = homeDir(shell);
  const store = loadSharedKeys(home);
  if (store.broken) {
    io.err(BROKEN_MESSAGE);
    return 1;
  }
  if (!Object.hasOwn(store.keys, name)) {
    io.out(`${name} was not shared`);
    return 0;
  }
  const { [name]: _removed, ...remaining } = store.keys;
  saveSharedKeys(remaining, home);
  io.out(`removed ${name}; ${NEXT_START}`);
  return 0;
}
