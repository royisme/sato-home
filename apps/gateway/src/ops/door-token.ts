// Runtime loopback door token file (k-webauth-1): persists the running gateway's process token at
// `<homeDir>/run/door.token` (dir 0o700, file 0o600) so local CLI programs (`homeagent input`,
// `homeagent device`) and sibling services (`voice-notes`) authenticate to loopback `/input` and
// `/device/` even when remote web auth omits inline tokens from served HTML.
//
// Callers: `channels/page/gateway.ts` (write on start, remove on stop), `cli/device.ts` (read), tests.

import { chmodSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { homeDir, writeAtomic } from "../config/store";

const RUN_DIR = "run";
const TOKEN_FILE = "door.token";

export const doorTokenPath = (home: string = homeDir()): string => join(home, RUN_DIR, TOKEN_FILE);

/** Atomically writes the process door token with 0o600 permissions inside a 0o700 run directory. */
export function writeDoorTokenFile(token: string, home: string = homeDir()): string {
  const dir = join(home, RUN_DIR);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const path = join(dir, TOKEN_FILE);
  writeAtomic(path, `${token}\n`);
  return path;
}

/** Reads a non-empty door token from `<home>/run/door.token`, or undefined when absent or unreadable. */
export function readDoorTokenFile(home: string = homeDir()): string | undefined {
  try {
    const value = readFileSync(doorTokenPath(home), "utf8").trim();
    return value === "" ? undefined : value;
  } catch {
    return undefined;
  }
}

/** Removes `<home>/run/door.token` if it still holds `expectedToken` (never removes a newer gateway's file). */
export function removeDoorTokenFile(expectedToken: string, home: string = homeDir()): void {
  try {
    if (readDoorTokenFile(home) !== expectedToken) return;
    unlinkSync(doorTokenPath(home));
  } catch {
    // Missing or already replaced on shutdown needs no action.
  }
}
