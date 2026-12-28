// The paths a write grant can never name (s-sbx-2): the sandbox's own denyRead list under the
// owner's home, any env file, and (s-rev-1) what runs at the owner's login and the gateway's own
// checkout, so that no reviewer is ever asked about them. The rule lives in one place so the host (executor/write-grant.ts)
// and the gate inside the child (executor/pi-approval-ext.ts) refuse the same paths: a path the
// host would refuse must never reach the owner as a question, and a path the child refuses must
// never be answered with "the owner denied it" — the owner was never asked.
// Callers: executor/write-grant.ts, executor/pi-approval-ext.ts, executor/sandbox.ts.

import { spawnSync } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { inside } from "../claude/scope";

/**
 * The home paths the sandbox denies for reading (executor/sandbox.ts keeps the same list): a
 * grant that named one of them would open the owner's keys to a task.
 */
export const PROTECTED_HOME: readonly string[] = [
  ".ssh",
  ".config/zsh",
  ".homeagent",
  ".aws",
  ".gnupg",
  ".config/gh",
  ".npmrc",
  ".netrc",
  ".git-credentials",
  ".config/gcloud",
];

/**
 * The home paths the sandbox denies for writing (srt grants those writes itself). A grant names
 * one file of the owner's own work, never a directory of the sandbox's own bookkeeping.
 */
export const PROTECTED_WRITE: readonly string[] = [".npm/_logs", ".claude/debug"];

/**
 * The home paths that run at the owner's login (s-rev-1): a launchd job and the shell start files.
 * Only `refusalOf` reads this list; the sandbox keeps its own, so its profile does not change.
 */
const PROTECTED_STARTUP: readonly string[] = ["Library/LaunchAgents", ".zshrc", ".zprofile", ".bashrc"];

/**
 * A path as the filesystem sees it: on macOS `/var` and `/private/var` are one path, and the path
 * a rule compares with is always the resolved one.
 */
const real = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

let checkouts: string[] | undefined;

/**
 * The checkout the gateway runs from and the main checkout it belongs to, found as
 * executor/sandbox.ts finds them. Its policy, sandbox and config are the files a task must never
 * change, whoever reviews the write.
 */
const gatewayCheckouts = (): string[] => {
  if (checkouts === undefined) {
    const gateway = fileURLToPath(new URL("../../../../", import.meta.url));
    const git = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd: gateway, encoding: "utf8", timeout: 10000,
    });
    checkouts = [...new Set([real(gateway), real(git.status === 0 ? dirname(git.stdout.trim()) : gateway)])];
  }
  return checkouts;
};

/**
 * Why this path can never be granted, or undefined when it can. The reasons are words, not codes:
 * the owner hears them.
 *
 * - an env file: any name that starts with `.env`, whatever its case (a loader reads `.ENV` as
 *   `.env` on a case-insensitive volume);
 * - a protected file: the path is under one of the sandbox's own denyRead entries;
 * - a protected path: the sandbox's own write entries, and for a write what runs at the owner's login;
 * - the gateway's checkout, for a write: outside the agent home, which stays writable (s-rev-1).
 *   A read of it keeps its old rule: the owner is asked, nothing is refused;
 * - a directory: a grant names one file, never a subtree.
 */
export const refusalOf = (
  path: string, home: string, root: string, kind: "read" | "write",
): string | undefined => {
  if (basename(path).toLowerCase().startsWith(".env")) return "an env file";
  if (home !== "") {
    const base = real(home);
    for (const entry of PROTECTED_HOME) {
      if (inside(path, resolve(base, entry))) return "a protected file";
    }
    for (const entry of kind === "write" ? [...PROTECTED_WRITE, ...PROTECTED_STARTUP] : PROTECTED_WRITE) {
      if (inside(path, resolve(base, entry))) return "a protected path";
    }
  }
  if (
    kind === "write" && !inside(path, real(resolve(root)))
    && gatewayCheckouts().some((checkout) => inside(path, checkout))
  ) {
    return "part of the gateway's checkout";
  }
  try {
    if (statSync(path, { throwIfNoEntry: false })?.isDirectory() === true) return "a directory";
  } catch {
    // The path cannot be read (the sandbox closed it): that is not a directory, and the rule that
    // closed it is one of the two above.
  }
  return undefined;
};
