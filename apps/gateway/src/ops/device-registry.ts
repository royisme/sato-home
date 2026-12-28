// The paired devices (s-dev-1): `<home>/devices.json` keeps only `{name, sha256, createdAt}`, never
// a token. `pairDevice` writes the token once to `<home>/devices/<name>.token` (mode 600); the file
// is re-read on every check, so `revokeDevice` takes effect on the device's next upgrade.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type DeviceEntry = { name: string; sha256: string; createdAt: string };

const NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const registryPath = (home: string) => join(home, "devices.json");
const tokenPath = (home: string, name: string) => join(home, "devices", `${name}.token`);
const hash = (token: string) => createHash("sha256").update(token).digest("hex");

export function listDevices(home: string): DeviceEntry[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(registryPath(home), "utf8"));
    return Array.isArray(parsed) ? (parsed as DeviceEntry[]) : [];
  } catch {
    return []; // no file, or an unreadable one: nobody is paired
  }
}

function save(home: string, entries: DeviceEntry[]): void {
  mkdirSync(home, { recursive: true });
  const tmp = `${registryPath(home)}.tmp`;
  writeFileSync(tmp, JSON.stringify(entries, null, 2), { mode: 0o600 });
  renameSync(tmp, registryPath(home));
}

/** Pairs a new device and returns where its token file is; the token itself is never returned. */
export function pairDevice(home: string, name: string, now: () => Date = () => new Date()): string {
  if (!NAME.test(name)) throw new Error("device name: 1-32 chars of a-z, 0-9, _ or -");
  const entries = listDevices(home);
  if (entries.some((entry) => entry.name === name)) throw new Error(`device ${name} is already paired`);
  const token = randomBytes(32).toString("hex");
  mkdirSync(join(home, "devices"), { recursive: true });
  const path = tokenPath(home, name);
  writeFileSync(path, `${token}\n`, { mode: 0o600, flag: "w" });
  chmodSync(path, 0o600);
  save(home, [...entries, { name, sha256: hash(token), createdAt: now().toISOString() }]);
  return path;
}

/** Removes the device and its token file; false when no such device was paired. */
export function revokeDevice(home: string, name: string): boolean {
  const entries = listDevices(home);
  if (!entries.some((entry) => entry.name === name)) return false;
  save(home, entries.filter((entry) => entry.name !== name));
  if (NAME.test(name) && existsSync(tokenPath(home, name))) unlinkSync(tokenPath(home, name));
  return true;
}

/** The device a token belongs to, or null. Every entry is compared, so the time does not say which matched. */
export function deviceForToken(home: string, token: string): string | null {
  const wanted = Buffer.from(hash(token), "hex");
  let found: string | null = null;
  for (const entry of listDevices(home)) {
    const have = Buffer.from(String(entry.sha256), "hex");
    if (have.length === wanted.length && timingSafeEqual(have, wanted)) found = entry.name;
  }
  return found;
}
