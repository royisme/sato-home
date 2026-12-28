// The read-only install check (s-inst-1): one line per check, `ok|failed|unknown <name> — <reason>`.
// It writes no file, contacts no provider and starts nothing; the gateway probes of ops/health.ts
// are deliberately not run (the gateway may be down). Command output never reaches a reason: a
// reason is fixed text, or a message the startup code itself builds from paths and model names.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ENV_KEYS, REQUIRED_KEYS } from "../config/env-keys";
import { resolveEnv } from "../config/env-store";
import { DISTRIBUTION } from "../config/distribution";
import { ConfigSchema, defaultConfig, firstIssuePath, type AppConfig } from "../config/schema";
import { mergeValue } from "../config/diff";

type Env = Record<string, string | undefined>;

/** One command outcome: its exit code and stdout, both supplied by tests. */
export type RunnerResult = { code: number; stdout: string };
export type DoctorRunner = (argv: string[], env: Env) => RunnerResult;
export type DoctorStatus = "ok" | "failed" | "unknown";
export type DoctorCheck = { name: string; status: DoctorStatus; reason: string };

/** The tools the gateway calls; `git` is probed separately through rev-parse (the worktree check). */
const TOOLS = ["bun", "pnpm", "ffmpeg", "pi", "claude"];

/** The pre-launchd label (ops/README.md); a loaded copy keeps two gateways fighting for the port. */
export const OLD_LAUNCHD_LABEL = "com.homeagent.demo";

export const runCommand: DoctorRunner = (argv, env) => {
  try {
    const stdout = execFileSync(argv[0]!, argv.slice(1), {
      env, encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"],
    });
    return { code: 0, stdout };
  } catch (error) {
    // Command output and errors can hold credentials; keep only what the checks compare.
    const failure = error as { status?: number; stdout?: string };
    return { code: failure.status ?? 1, stdout: typeof failure.stdout === "string" ? failure.stdout : "" };
  }
};

/** One output line; the reason is the only free text and never holds a secret. */
export function formatCheck(check: DoctorCheck): string {
  return `${check.status} ${check.name} — ${check.reason}`;
}

/** Caller: scripts/doctor.ts. Every input is injectable so tests need no real tools or home. */
export function doctor({ env, home, root, run }: {
  env: Env;
  /** The user's home directory; HOMEAGENT_HOME overrides ~/.homeagent. */
  home: string;
  /** The repository root: where node_modules and apps/webui live. */
  root: string;
  run: DoctorRunner;
}): DoctorCheck[] {
  const checks: DoctorCheck[] = TOOLS.map((tool) => {
    const found = run([tool, tool === "ffmpeg" ? "-version" : "--version"], env).code === 0;
    return { name: tool, status: found ? "ok" : "failed", reason: found ? "found on PATH" : "not found on PATH" };
  });
  // The config check reuses the startup schema; a missing file is the gateway's default path. It runs first because
  // the private endpoint check depends on the config the gateway would run (k-public-seam-1).
  const directory = env.HOMEAGENT_HOME || join(home, ".homeagent");
  const file = join(directory, "config.json");
  let persisted: AppConfig | undefined;
  let configCheck: DoctorCheck;
  if (!existsSync(file)) {
    configCheck = { name: "config.json", status: "ok", reason: "absent; gateway will use defaults" };
  } else {
    let reason: string | undefined;
    try {
      // The file holds the owner's overrides (s-cfgov-1): the defaults fill in the rest.
      const parsed = ConfigSchema.safeParse(mergeValue(defaultConfig(), JSON.parse(readFileSync(file, "utf8"))));
      if (parsed.success) persisted = parsed.data;
      else reason = `invalid settings (${firstIssuePath(parsed.error)})`;
    } catch (error) {
      // A read failure (a directory, permissions) is not a parse failure; either way no file content is echoed.
      reason = (error as NodeJS.ErrnoException).code === undefined ? "invalid JSON" : "unreadable";
    }
    configCheck = persisted === undefined
      ? { name: "config.json", status: "failed", reason: reason ?? "unreadable" }
      : { name: "config.json", status: "ok", reason: "valid" };
  }
  const effective = persisted ?? defaultConfig();

  // r-webdrop-1: the built page, not only its directory: an empty dist would serve no chat app.
  const webuiBuilt = existsSync(join(root, "apps", "webui", "dist", "index.html"));
  checks.push(
    {
      name: "node_modules/.bin/srt",
      status: existsSync(join(root, "node_modules", ".bin", "srt")) ? "ok" : "failed",
      reason: existsSync(join(root, "node_modules", ".bin", "srt")) ? "present" : "absent (bun install)",
    },
    {
      name: "apps/webui/dist",
      status: webuiBuilt ? "ok" : "failed",
      reason: webuiBuilt ? "present" : "absent (bun run webui:build)",
    },
  );
  // The private endpoint is checked only when an enabled layer would call it (k-public-seam-1).
  if (DISTRIBUTION.usesPrivateRoute(effective)) {
    const endpoint = DISTRIBUTION.readPrivateEndpoint(join(home, ".pi", "agent", "models.json"));
    checks.push({
      name: "magpie",
      status: endpoint === undefined ? "failed" : "ok",
      reason: endpoint === undefined ? "absent from ~/.pi/agent/models.json" : "configured",
    });
  }
  checks.push(configCheck);

  // The keys resolve the way the server resolves them (s-env-1): the shell first, then env.json.
  const resolved = resolveEnv({ ...env, HOMEAGENT_HOME: directory });
  for (const key of ENV_KEYS) {
    const set = resolved[key] !== undefined;
    // s-inst-2: only a required key fails when missing; an optional one has a default (i-doctor).
    checks.push({
      name: key,
      status: set || !REQUIRED_KEYS.includes(key) ? "ok" : "failed",
      reason: set ? "set" : REQUIRED_KEYS.includes(key) ? "missing" : "unset (default)",
    });
  }

  checks.push(worktreeStatus(
    run(["git", "rev-parse", "--git-dir"], env),
    run(["git", "rev-parse", "--git-common-dir"], env),
  ));

  const labelRun = run(["launchctl", "list", OLD_LAUNCHD_LABEL], env);
  checks.push({
    name: OLD_LAUNCHD_LABEL,
    status: labelRun.code === 0 ? "failed" : "ok",
    reason: labelRun.code === 0 ? "loaded" : "not loaded",
  });
  return checks;
}

/** The worktree verdict of the two `git rev-parse` calls; the installer reuses it (s-inst-3). */
export function worktreeStatus(gitDir: RunnerResult, commonDir: RunnerResult): DoctorCheck {
  return gitDir.code !== 0 || commonDir.code !== 0
    ? { name: "worktree", status: "unknown", reason: "git rev-parse failed" }
    : gitDir.stdout.trim() === commonDir.stdout.trim()
      ? { name: "worktree", status: "ok", reason: "not a worktree" }
      : { name: "worktree", status: "failed", reason: "a git worktree (git-dir differs from common-dir)" };
}
