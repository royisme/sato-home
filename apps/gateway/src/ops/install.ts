// One-command install (s-inst-3): the worktree refusal, dependencies, the chat app build, the doctor
// gates, the old-label cleanup, the launchd install and a healthz wait. Every command goes through an
// injectable runner, so tests script launchctl, curl, bun, pnpm and the doctor without touching the machine.
// r-webdrop-1: the chat app is built into a staging directory beside `apps/webui/dist`, because a
// running gateway keeps its cached index.html and reads assets from disk per request: `dist` is
// switched only after the staged build and the doctor pass, keeps the old hashed assets, and is rolled
// back when the final strict doctor fails. Caller: scripts/install.sh. It writes no key file (that is
// `homeagent config set`) and never changes scripts/launchd.sh behaviour.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { homeDir } from "../config/store";
import { OLD_LAUNCHD_LABEL, worktreeStatus, type RunnerResult } from "./doctor";

export const HEALTHZ_URL = "http://127.0.0.1:8787/healthz";
/** Under homeDir(), matching StandardErrorPath of the plist scripts/launchd.sh installs. */
const ERROR_LOG = join("logs", "gateway.err.log");
const HEALTH_TIMEOUT_MS = 60_000;
const POLL_INTERVAL_MS = 1_000;
const TAIL_LINES = 30;
/** The repository root, four levels above this file (apps/gateway/src/ops). */
const REPO_ROOT = join(import.meta.dir, "..", "..", "..", "..");
/** The doctor checks the first gate lets through: dist is not switched yet, the old label is booted out next. */
const PRE_SWITCH_ALLOWED = new Set(["apps/webui/dist", OLD_LAUNCHD_LABEL]);
/** The name of a failed doctor line (`failed <name> — <reason>`); it must not match an `ok` or `unknown` line. */
const FAILED_LINE = /^failed (.+?) — /;
/** What a staged index.html must hold: the gateway's token slot and the `/webui/` asset base. */
const STAGED_MARKERS = ["__TOKEN__", "/webui/assets/"];

export type InstallRunner = (argv: string[]) => Promise<RunnerResult>;

export const runCommand: InstallRunner = async (argv) => {
  const child = Bun.spawn(argv, { stdout: "pipe", stderr: "inherit" });
  return { code: await child.exited, stdout: await new Response(child.stdout).text() };
};

type Deps = {
  /** `~/.homeagent` or HOMEAGENT_HOME; only the gateway error log is read from it. */
  home: string;
  uid: number;
  run: InstallRunner;
  log: (line: string) => void;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** The repository root holding `apps/webui`; tests pass a temp directory. Defaults to this checkout. */
  root?: string;
};

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** One doctor run: its lines go to the log; the exit code and the names of the failed checks come back. */
async function runDoctor(deps: Deps, label: string): Promise<{ code: number; failed: string[] }> {
  deps.log(`install: doctor (${label})`);
  const result = await deps.run(["bun", "scripts/doctor.ts"]);
  const lines = result.stdout.split("\n").filter((line) => line.trim() !== "").map((line) => line.trim());
  for (const line of lines) deps.log(line);
  return { code: result.code, failed: lines.flatMap((line) => FAILED_LINE.exec(line)?.slice(1, 2) ?? []) };
}

/** Caller: scripts/install.sh. Tests script every command through `run` and a fake clock. */
export async function install(deps: Deps): Promise<number> {
  const fail = (reason: string): number => {
    deps.log(`install: ${reason}`);
    return 1;
  };

  // The doctor's worktree check, before anything runs: never install from a git worktree.
  const worktree = worktreeStatus(
    await deps.run(["git", "rev-parse", "--git-dir"]),
    await deps.run(["git", "rev-parse", "--git-common-dir"]),
  );
  if (worktree.status === "failed") {
    deps.log(`install: refusing to install: this checkout is ${worktree.reason}; install from the main checkout`);
    return 1;
  }

  deps.log("install: bun install --frozen-lockfile");
  if ((await deps.run(["bun", "install", "--frozen-lockfile"])).code !== 0) return fail("bun install failed");

  const webui = join(deps.root ?? REPO_ROOT, "apps", "webui");
  const stage = mkdtempSync(join(webui, ".dist-stage-"));
  try {
    return await buildAndSwitch(deps, webui, stage, fail);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

/** Build into `stage`, gate it, switch it in as `dist` (rolled back on a later failure), then start the service. */
async function buildAndSwitch(deps: Deps, webui: string, stage: string, fail: (reason: string) => number): Promise<number> {
  deps.log("install: build the chat app into a staging directory");
  if ((await deps.run(["pnpm", "--dir", webui, "install", "--frozen-lockfile"])).code !== 0) return fail("pnpm install in apps/webui failed");
  if ((await deps.run(["pnpm", "--dir", webui, "exec", "vite", "build", "--outDir", stage])).code !== 0) {
    return fail("the chat app build failed");
  }
  const index = join(stage, "index.html");
  const html = existsSync(index) ? readFileSync(index, "utf8") : "";
  const lacking = STAGED_MARKERS.filter((marker) => !html.includes(marker));
  if (lacking.length > 0) return fail(`the staged chat app build lacks ${lacking.join(" and ")} in index.html; apps/webui/dist is unchanged`);

  const pre = await runDoctor(deps, "read-only, before the switch");
  const blocking = pre.failed.filter((name) => !PRE_SWITCH_ALLOWED.has(name));
  if (blocking.length > 0) return fail(`stopping: ${blocking.length} failed doctor check(s) above; fix and run again`);
  if (pre.code !== 0 && pre.failed.length === 0) return fail(`stopping: doctor exited ${pre.code}; fix and run again`);

  // The old hashed assets stay, so a gateway still holding the old index.html keeps getting 200 until it restarts.
  const dist = join(webui, "dist");
  mkdirSync(join(stage, "assets"), { recursive: true });
  const oldAssets = join(dist, "assets");
  const kept = existsSync(oldAssets) ? readdirSync(oldAssets).filter((name) => !existsSync(join(stage, "assets", name))) : [];
  for (const name of kept) cpSync(join(oldAssets, name), join(stage, "assets", name), { recursive: true });

  const backupRoot = mkdtempSync(join(webui, ".dist-old-"));
  const backup = join(backupRoot, "dist");
  const hadDist = existsSync(dist);
  if (hadDist) renameSync(dist, backup);
  const undo = (reason: string): number => {
    rmSync(dist, { recursive: true, force: true });
    if (hadDist) renameSync(backup, dist);
    rmSync(backupRoot, { recursive: true, force: true });
    return fail(`${reason}; apps/webui/dist is back to the previous build`);
  };
  try {
    renameSync(stage, dist);
  } catch (error) {
    return undo(`could not switch apps/webui/dist: ${message(error)}`);
  }

  // The pre-launchd label: two gateways would fight for the port, so boot it out — only if loaded.
  if ((await deps.run(["launchctl", "list", OLD_LAUNCHD_LABEL])).code === 0) {
    deps.log(`install: ${OLD_LAUNCHD_LABEL} is loaded; booting it out`);
    if ((await deps.run(["launchctl", "bootout", `gui/${deps.uid}/${OLD_LAUNCHD_LABEL}`])).code !== 0) {
      return undo(`launchctl bootout ${OLD_LAUNCHD_LABEL} failed`);
    }
  }

  const final = await runDoctor(deps, "read-only, strict");
  if (final.failed.length > 0) return undo(`stopping: ${final.failed.length} failed doctor check(s) above; fix and run again`);
  if (final.code !== 0) return undo(`stopping: doctor exited ${final.code}; fix and run again`);
  rmSync(backupRoot, { recursive: true, force: true });
  return startService(deps, fail);
}

/** The launchd install and the healthz wait. */
async function startService(deps: Deps, fail: (reason: string) => number): Promise<number> {
  deps.log("install: scripts/launchd.sh install");
  if ((await deps.run(["bash", "scripts/launchd.sh", "install"])).code !== 0) {
    return fail("scripts/launchd.sh install failed");
  }
  const status = await deps.run(["bash", "scripts/launchd.sh", "status"]);
  if (status.stdout.includes("launchctl: not loaded")) {
    deps.log("install: scripts/launchd.sh install (again: status said not loaded)");
    if ((await deps.run(["bash", "scripts/launchd.sh", "install"])).code !== 0) {
      return fail("scripts/launchd.sh install (second run) failed");
    }
  }

  deps.log(`install: waiting for ${HEALTHZ_URL}`);
  const deadline = deps.now() + HEALTH_TIMEOUT_MS;
  for (;;) {
    const health = await deps.run([
      "curl", "--max-time", "3", "-s", "-o", "/dev/null", "-w", "%{http_code}", HEALTHZ_URL,
    ]);
    if (health.code === 0 && health.stdout.trim() === "200") {
      deps.log("install: gateway healthy");
      return 0;
    }
    if (deps.now() >= deadline) break;
    await deps.sleep(POLL_INTERVAL_MS);
  }
  const errorLog = join(deps.home, ERROR_LOG);
  deps.log(`install: no 200 from ${HEALTHZ_URL} within ${HEALTH_TIMEOUT_MS / 1000} s; last ${TAIL_LINES} lines of ${errorLog}:`);
  const tail = existsSync(errorLog)
    ? readFileSync(errorLog, "utf8").split("\n").filter((line) => line !== "").slice(-TAIL_LINES)
    : [];
  if (tail.length === 0) deps.log(`install: no error log at ${errorLog}`);
  for (const line of tail) deps.log(line);
  return 1;
}

if (import.meta.main) {
  process.exit(await install({
    home: homeDir(),
    uid: process.getuid!(),
    run: runCommand,
    log: (line) => console.log(line),
    now: () => Date.now(),
    sleep: Bun.sleep,
  }));
}
