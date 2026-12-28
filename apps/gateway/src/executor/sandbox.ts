import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { realpathSync, writeFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import type { SandboxSettings } from "@anthropic-ai/claude-agent-sdk";
import type { SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import { PROTECTED_HOME, PROTECTED_WRITE } from "./protected-paths";

export const SRT_BIN = new URL("../../../../node_modules/.bin/srt", import.meta.url).pathname;

/** `root` is where the task may write: the agent home for a task, the features directory for a feature. */
type SandboxTask = { cwd: string; root: string; home?: string; env: Record<string, string | undefined> };
type SandboxConfig = { allowedDomains: string[] };

// The sandbox matches real paths: on macOS $TMPDIR is under /var, a link to /private/var, and a grant
// on the link path allows nothing (mkdir fails with EPERM). So the base is resolved first.
function realDir(path: string): string {
  try { return realpathSync(path); } catch { return resolve(path); }
}

// Stable across a gateway restart so Pi can resume the session by id without writing to ~/.pi.
export const piTempDir = (task: SandboxTask): string =>
  join(realDir(task.env.TMPDIR ?? tmpdir()), `homeagent-pi-${createHash("sha256").update(resolve(task.cwd)).digest("hex")}`);

// pi locks the resolved auth.json (pi 1.5.1+), and proper-lockfile makes the lock a directory beside
// that file; so the pi session's profile grants this one lock directory, not the whole agent dir.
export const piAuthLock = (task: SandboxTask): string =>
  `${realDir(join(task.home ?? task.env.HOME ?? "", ".pi/agent/auth.json"))}.lock`;

function mainCheckout(cwd: string): string {
  const git = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
    cwd, encoding: "utf8", timeout: 10000,
  });
  return git.status === 0 ? dirname(git.stdout.trim()) : resolve(cwd);
}

/** `networkGrants` are the hosts this task alone was granted (s-net-1); the config's list is never touched. */
export function buildSandboxSettings(
  task: SandboxTask, config: SandboxConfig, writeGrants: string[] = [], networkGrants: string[] = [],
): SandboxRuntimeConfig {
  const home = task.home ?? task.env.HOME ?? "";
  const gatewayRoot = fileURLToPath(new URL("../../../../", import.meta.url));
  const roots = new Set([realDir(task.root), gatewayRoot, mainCheckout(gatewayRoot), mainCheckout(task.cwd)]);
  return {
    network: { allowedDomains: [...config.allowedDomains, ...networkGrants], deniedDomains: [] },
    filesystem: {
      allowWrite: [realDir(task.root), piTempDir(task), ...writeGrants.map((path) => ({ path, literal: true as const }))],
      denyRead: [
        ...PROTECTED_HOME.map((path) => join(home, path)),
        // srt supports * and **/; cover untracked secrets anywhere under these directories.
        ...[...roots].flatMap((root) => [join(root, ".env*"), join(root, "**/.env*")]),
      ],
      // srt grants these convenience writes itself; tasks don't need them.
      denyWrite: PROTECTED_WRITE.map((path) => join(home, path)),
    },
  };
}

/**
 * The SDK's `sandbox` option for the Claude backend (s-sbx-6): the same profile, the SDK's own srt
 * running the Bash tool. Literal entries become plain paths, which the SDK's schema takes. Auto-allow
 * is off because it would skip canUseTool, where the hard stops are; unsandboxed commands are off
 * because the gate counts on the sandbox holding every command.
 */
export function claudeSandbox(settings: SandboxRuntimeConfig): SandboxSettings {
  const paths = (entries: Array<string | { path: string }>) =>
    entries.map((entry) => (typeof entry === "string" ? entry : entry.path));
  const { network, filesystem } = settings;
  return {
    enabled: true,
    failIfUnavailable: true,
    autoAllowBashIfSandboxed: false,
    allowUnsandboxedCommands: false,
    network: { allowedDomains: network.allowedDomains, deniedDomains: network.deniedDomains },
    filesystem: {
      allowWrite: paths(filesystem.allowWrite),
      denyRead: paths(filesystem.denyRead),
      denyWrite: paths(filesystem.denyWrite),
    },
  };
}

const shellWord = (word: string) => `'${word.replaceAll("'", "'\\''")}'`;

export function wrapCommand(
  command: string,
  args: string[],
  settingsPath: string,
  task: SandboxTask,
  srtCommand = SRT_BIN,
): { command: string; args: string[] } {
  const agentDir = join(piTempDir(task), "agent");
  const original = join(task.home ?? task.env.HOME ?? "", ".pi/agent");
  // pi locks auth.json beside its resolved file, so the profile grants that one lock directory
  // (`piAuthLock`); sessions stay in the temp dir, host files stay read-only, no key is copied.
  // The provider map and auth are linked into the temp agent dir, so pi reads them from there.
  const links = ["models.json", "auth.json"].map((name) =>
    `if [ -f ${shellWord(join(original, name))} ]; then ln -sf ${shellWord(join(original, name))} ${shellWord(join(agentDir, name))}; fi`,
  );
  // srt injects NO_PROXY for loopback. Clear it *inside* srt so magpie also passes its allowlist.
  const invocation = ["env", "NO_PROXY=", "no_proxy=", `PI_CODING_AGENT_DIR=${agentDir}`, command, ...args]
    .map(shellWord).join(" ");
  return {
    command: srtCommand,
    args: ["--settings", settingsPath, "-c", `mkdir -p ${shellWord(agentDir)} && ${links.join("; ")}; exec ${invocation}`],
  };
}

/** Only host I/O: a secret-free settings file, removed when the child exits or fails to spawn. */
export function writeSettingsFile(settings: SandboxRuntimeConfig, dir = tmpdir()): { path: string; cleanup(): void } {
  const path = join(dir, `ha-srt-${randomUUID()}.json`);
  writeFileSync(path, `${JSON.stringify(settings)}\n`, { mode: 0o600 });
  return { path, cleanup: () => rmSync(path, { force: true }) };
}
