// Proves doctor reports installation, config, price and key state from isolated fixtures without leaking values.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { doctor, formatCheck, type DoctorRunner } from "./doctor";
import { ENV_KEYS, REQUIRED_KEYS } from "../config/env-keys";
import { DISTRIBUTION } from "../config/distribution";
import { defaultConfig } from "../config/schema";
import { privateRouteTest } from "../../test/distribution-fixture";

const dirs: string[] = [];
const base = { PATH: "/test/bin" };
const okRun: DoctorRunner = () => ({ code: 0, stdout: ".git\n" });
const launchctlNotLoaded: DoctorRunner = (argv) =>
  argv[0] === "launchctl" ? { code: 1, stdout: "" } : { code: 0, stdout: ".git\n" };

/** A runner that answers for the tools, for git's two rev-parse calls and for launchctl. */
const makeRun = (over: { without?: string[]; git?: { gitDir?: string; commonDir?: string; code?: number }; launchctl?: number } = {}): DoctorRunner =>
  (argv) => {
    if (argv[0] === "git") {
      const git = over.git ?? {};
      return {
        code: git.code ?? 0,
        stdout: `${argv[2] === "--git-dir" ? git.gitDir ?? ".git" : git.commonDir ?? ".git"}\n`,
      };
    }
    if (argv[0] === "launchctl") return { code: over.launchctl ?? 1, stdout: "" };
    return { code: (over.without ?? []).includes(argv[0]!) ? 1 : 0, stdout: "" };
  };

/** The values `config set` would put in env.json: every ENV_KEYS name, so every key check is `set`. */
const allKeys = Object.fromEntries(ENV_KEYS.map((key) => [key, `fixture-${key}`]));

/**
 * A full, healthy install: tools, repo files, magpie, config, prices, env.json, plain checkout.
 * Its `env` carries the temp directory as HOMEAGENT_HOME, so no case reads the owner's env.json.
 */
const fixture = (setup?: {
  config?: string;
  envValues?: Record<string, string>;
  without?: string[];
  withSrt?: boolean;
  withDist?: boolean;
  withMagpie?: boolean;
}) => {
  mkdirSync(".local", { recursive: true });
  const home = mkdtempSync(join(process.cwd(), ".local", "doctor-"));
  const root = mkdtempSync(join(process.cwd(), ".local", "doctor-root-"));
  dirs.push(home, root);
  if (setup?.withSrt !== false) {
    mkdirSync(join(root, "node_modules", ".bin"), { recursive: true });
    writeFileSync(join(root, "node_modules", ".bin", "srt"), "");
  }
  if (setup?.withDist !== false) {
    mkdirSync(join(root, "apps", "webui", "dist"), { recursive: true });
    writeFileSync(join(root, "apps", "webui", "dist", "index.html"), "<!doctype html>");
  }
  if (setup?.withMagpie !== false) {
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(join(home, ".pi", "agent", "models.json"), JSON.stringify({
      providers: { magpie: { baseUrl: "http://127.0.0.1:18080/v1", apiKey: "fixture-magpie-key" } },
    }));
  }
  const directory = join(home, ".homeagent");
  mkdirSync(directory);
  if (setup?.config !== undefined) writeFileSync(join(directory, "config.json"), setup.config);
  if (setup?.envValues !== undefined) writeFileSync(join(directory, "env.json"), JSON.stringify(setup.envValues));
  return { home, root, directory, env: { ...base, HOMEAGENT_HOME: directory } };
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const statusOf = (checks: ReturnType<typeof doctor>, name: string) =>
  checks.find((check) => check.name === name);

const healthy = () => fixture({ config: "{}", envValues: allKeys });

test("a healthy install passes every check and prints one line each", () => {
  const { home, root, env } = healthy();
  const calls: string[][] = [];
  const checks = doctor({ env, home, root, run: (argv, source) => {
    expect(source).toBe(env);
    calls.push(argv);
    return launchctlNotLoaded(argv, env);
  } });
  expect(checks.every((check) => check.status === "ok")).toBe(true);
  expect(checks.map((check) => check.name)).toEqual([
    "bun", "pnpm", "ffmpeg", "pi", "claude", "node_modules/.bin/srt", "apps/webui/dist",
    // The private endpoint is checked only when the default config would call it (k-public-seam-1).
    ...(DISTRIBUTION.usesPrivateRoute(defaultConfig()) ? ["magpie"] : []), "config.json", ...ENV_KEYS, "worktree", "com.homeagent.demo",
  ]);
  expect(calls.slice(0, 5)).toEqual([
    ["bun", "--version"], ["pnpm", "--version"], ["ffmpeg", "-version"], ["pi", "--version"], ["claude", "--version"],
  ]);
  expect(checks.map(formatCheck).every((line) => /^(ok|failed|unknown) .+ — .+$/.test(line))).toBe(true);
});

for (const tool of ["bun", "pnpm", "ffmpeg", "pi", "claude"]) {
  test(`a missing ${tool} fails only its own line`, () => {
    const { home, root, env } = healthy();
    const checks = doctor({ env, home, root, run: makeRun({ without: [tool] }) });
    expect(statusOf(checks, tool)).toEqual({ name: tool, status: "failed", reason: "not found on PATH" });
    expect(checks.filter((check) => check.status === "failed").map((check) => check.name)).toEqual([tool]);
  });
}

test("node_modules/.bin/srt is looked up under the injected root", () => {
  const present = healthy();
  expect(statusOf(doctor({ env: present.env, home: present.home, root: present.root, run: okRun }), "node_modules/.bin/srt"))
    .toEqual({ name: "node_modules/.bin/srt", status: "ok", reason: "present" });
  const absent = fixture({ config: "{}", withSrt: false });
  expect(statusOf(doctor({ env: absent.env, home: absent.home, root: absent.root, run: okRun }), "node_modules/.bin/srt"))
    .toEqual({ name: "node_modules/.bin/srt", status: "failed", reason: "absent (bun install)" });
});

test("apps/webui/dist/index.html is looked up under the injected root; an empty dist fails", () => {
  const present = healthy();
  expect(statusOf(doctor({ env: present.env, home: present.home, root: present.root, run: okRun }), "apps/webui/dist"))
    .toEqual({ name: "apps/webui/dist", status: "ok", reason: "present" });
  const absent = fixture({ config: "{}", withDist: false });
  expect(statusOf(doctor({ env: absent.env, home: absent.home, root: absent.root, run: okRun }), "apps/webui/dist"))
    .toEqual({ name: "apps/webui/dist", status: "failed", reason: "absent (bun run webui:build)" });
  const empty = fixture({ config: "{}", withDist: false });
  mkdirSync(join(empty.root, "apps", "webui", "dist"), { recursive: true });
  expect(statusOf(doctor({ env: empty.env, home: empty.home, root: empty.root, run: okRun }), "apps/webui/dist"))
    .toEqual({ name: "apps/webui/dist", status: "failed", reason: "absent (bun run webui:build)" });
});

privateRouteTest("the magpie block is read from ~/.pi/agent/models.json of the injected home", () => {
  const { home, root, env } = healthy();
  expect(statusOf(doctor({ env, home, root, run: okRun }), "magpie"))
    .toEqual({ name: "magpie", status: "ok", reason: "configured" });
  const withoutBlock = fixture({ config: "{}", withMagpie: false });
  mkdirSync(join(withoutBlock.home, ".pi", "agent"), { recursive: true });
  writeFileSync(join(withoutBlock.home, ".pi", "agent", "models.json"), "{}");
  expect(statusOf(doctor({ env: withoutBlock.env, home: withoutBlock.home, root: withoutBlock.root, run: okRun }), "magpie"))
    .toEqual({ name: "magpie", status: "failed", reason: "absent from ~/.pi/agent/models.json" });
});

test("a missing config.json stays missing and defaults are used", () => {
  const { home, root, directory, env } = fixture({ envValues: allKeys });
  expect(statusOf(doctor({ env, home, root, run: launchctlNotLoaded }), "config.json"))
    .toEqual({ name: "config.json", status: "ok", reason: "absent; gateway will use defaults" });
  expect(existsSync(join(directory, "config.json"))).toBe(false);
  expect(readdirSync(directory)).toEqual(["env.json"]);
});

test("a broken config.json is reported without repairing or echoing it", () => {
  for (const [text, reason] of [
    ['{"secret":"fixture-gemini",', "invalid JSON"] as const,
    ['{"language":"francais"}', "invalid settings (language)"] as const,
  ]) {
    const { home, root, directory, env } = fixture({ config: text, envValues: {} });
    expect(statusOf(doctor({ env, home, root, run: okRun }), "config.json"))
      .toEqual({ name: "config.json", status: "failed", reason });
    expect(readFileSync(join(directory, "config.json"), "utf8")).toBe(text);
    expect(readdirSync(directory).sort()).toEqual(["config.json", "env.json"]);
  }
});

test("an unreadable config.json is reported without altering it", () => {
  const { home, root, directory, env } = fixture({ envValues: {} });
  mkdirSync(join(directory, "config.json"));
  expect(statusOf(doctor({ env, home, root, run: okRun }), "config.json"))
    .toEqual({ name: "config.json", status: "failed", reason: "unreadable" });
  expect(readdirSync(join(directory, "config.json"))).toEqual([]);
});

test("HOMEAGENT_HOME selects the checked directory instead of the injected home", () => {
  const fallback = fixture({ config: '{"language":"francais"}' });
  const selected = fixture({ config: "{}" });
  const run = launchctlNotLoaded;
  expect(statusOf(doctor({ env: { ...base, HOMEAGENT_HOME: selected.directory }, home: fallback.home, root: selected.root, run }), "config.json")?.status).toBe("ok");
  expect(statusOf(doctor({ env: { ...base, HOMEAGENT_HOME: "" }, home: fallback.home, root: fallback.root, run }), "config.json")?.status).toBe("failed");
});

test("doctor reads keys through resolveEnv on its own home, not from a .env file", () => {
  const full = fixture({ config: "{}", envValues: allKeys });
  const allSet = doctor({ env: full.env, home: full.home, root: full.root, run: okRun })
    .filter((check) => (ENV_KEYS as readonly string[]).includes(check.name));
  expect(allSet.map((check) => `${check.status} ${check.reason}`)).toEqual(ENV_KEYS.map(() => "ok set"));
  expect(JSON.stringify(allSet)).not.toContain("fixture-");

  // Only GEMINI_API_KEY is set: the other required key fails, every optional key has a default.
  const punctured = fixture({ config: "{}", envValues: { GEMINI_API_KEY: "fixture-gemini" } });
  const checks = doctor({ env: punctured.env, home: punctured.home, root: punctured.root, run: okRun });
  expect(statusOf(checks, "GEMINI_API_KEY"))
    .toEqual({ name: "GEMINI_API_KEY", status: "ok", reason: "set" });
  expect(statusOf(checks, "FISH_AUDIO_API_KEY"))
    .toEqual({ name: "FISH_AUDIO_API_KEY", status: "failed", reason: "missing" });
  for (const key of ENV_KEYS.filter((key) => !REQUIRED_KEYS.includes(key))) {
    expect(statusOf(checks, key)).toEqual({ name: key, status: "ok", reason: "unset (default)" });
  }
  expect(checks.filter((check) => check.status === "failed" && (ENV_KEYS as readonly string[]).includes(check.name)).map((check) => check.name)).toEqual(["FISH_AUDIO_API_KEY"]);
  expect(JSON.stringify(checks)).not.toContain("fixture-");

  // A shell variable wins over env.json, as it does in the server (s-env-1).
  const shell = doctor({ env: { ...punctured.env, FISH_AUDIO_API_KEY: "fixture-shell" }, home: punctured.home, root: punctured.root, run: okRun });
  expect(statusOf(shell, "FISH_AUDIO_API_KEY")).toEqual({ name: "FISH_AUDIO_API_KEY", status: "ok", reason: "set" });
});

test("an equal git-dir and common-dir is a plain checkout", () => {
  const { home, root, env } = healthy();
  expect(statusOf(doctor({ env, home, root, run: makeRun() }), "worktree"))
    .toEqual({ name: "worktree", status: "ok", reason: "not a worktree" });
});

test("a differing git-dir and common-dir is a worktree", () => {
  const { home, root, env } = healthy();
  expect(statusOf(doctor({ env, home, root, run: makeRun({ git: { gitDir: "/repo/.git/worktrees/wt", commonDir: "/repo/.git" } }) }), "worktree"))
    .toEqual({ name: "worktree", status: "failed", reason: "a git worktree (git-dir differs from common-dir)" });
});

test("a failing git rev-parse is unknown, not failed", () => {
  const { home, root, env } = healthy();
  expect(statusOf(doctor({ env, home, root, run: makeRun({ git: { code: 128 } }) }), "worktree"))
    .toEqual({ name: "worktree", status: "unknown", reason: "git rev-parse failed" });
});

test("the old launchd label is checked through launchctl list", () => {
  const { home, root, env } = healthy();
  const calls: string[][] = [];
  const run: DoctorRunner = (argv) => {
    calls.push(argv);
    return argv[0] === "launchctl" ? { code: 1, stdout: "" } : { code: 0, stdout: ".git\n" };
  };
  expect(statusOf(doctor({ env, home, root, run }), "com.homeagent.demo"))
    .toEqual({ name: "com.homeagent.demo", status: "ok", reason: "not loaded" });
  expect(calls.at(-1)).toEqual(["launchctl", "list", "com.homeagent.demo"]);
  expect(statusOf(doctor({ env, home, root, run: makeRun({ launchctl: 0 }) }), "com.homeagent.demo"))
    .toEqual({ name: "com.homeagent.demo", status: "failed", reason: "loaded" });
});

test("the CLI never prints a planted key value on stdout or stderr", () => {
  const root = join(import.meta.dir, "..", "..", "..", "..");
  mkdirSync(".local", { recursive: true });
  const home = mkdtempSync(join(process.cwd(), ".local", "doctor-cli-"));
  dirs.push(home);
  const planted = "planted-fake-key-value";
  const child = Bun.spawnSync([process.execPath, "scripts/doctor.ts"], {
    cwd: root, env: {
      ...process.env,
      // A temp HOMEAGENT_HOME: the run reads no env.json of the owner's.
      HOMEAGENT_HOME: join(home, "homeagent-home"),
      GEMINI_API_KEY: planted, FISH_AUDIO_API_KEY: planted, FISH_AUDIO_VOICE_ID: planted,
      TELEGRAM_BOT_TOKEN: planted, TELEGRAM_CHAT_ID: planted, HOMEAGENT_WORKSPACE: planted,
    }, stdout: "pipe", stderr: "pipe",
  });
  const out = new TextDecoder().decode(child.stdout);
  const err = new TextDecoder().decode(child.stderr);
  expect(out.includes(planted)).toBe(false);
  expect(err.includes(planted)).toBe(false);
  for (const line of out.split("\n").filter((line) => line !== "")) {
    expect(line).toMatch(/^(ok|failed|unknown) \S.* — /);
  }
});

test("the CLI creates no HOMEAGENT_HOME directory: doctor only reads", () => {
  const root = join(import.meta.dir, "..", "..", "..", "..");
  mkdirSync(".local", { recursive: true });
  const home = mkdtempSync(join(process.cwd(), ".local", "doctor-cli-"));
  dirs.push(home);
  const target = join(home, "homeagent-home");
  Bun.spawnSync([process.execPath, "scripts/doctor.ts"], {
    cwd: root, env: { ...process.env, HOMEAGENT_HOME: target }, stdout: "pipe", stderr: "pipe",
  });
  expect(existsSync(target)).toBe(false);
  expect(readdirSync(home)).toEqual([]);
});
test("with no enabled layer on the private route, doctor has no magpie check and does not fail without the block (k-public-seam-1)", () => {
  const config = JSON.stringify({
    controller: { mouth: { enabled: false }, judge: { model: "off" } },
    task: { defaultModel: "google/gemini-3.5-flash-lite" },
    roles: { vision: { model: "google/gemini-3.5-flash-lite" } },
    reviewer: { models: [] },
  });
  const { home, root, env } = fixture({ config, envValues: allKeys, withMagpie: false });
  const checks = doctor({ env, home, root, run: makeRun() });
  expect(statusOf(checks, "config.json")).toEqual({ name: "config.json", status: "ok", reason: "valid" });
  expect(statusOf(checks, "magpie")).toBeUndefined();
  expect(checks.filter((check) => check.status === "failed")).toEqual([]);
});

test("with the mouth off and no review budget, the default judge and reviewer models need no magpie block (k-public-seam-1)", () => {
  // Only these four layers change: the judge and reviewer models keep their private defaults.
  const config = JSON.stringify({
    controller: { mouth: { enabled: false } },
    task: { defaultModel: "google/gemini-3.5-flash-lite" },
    roles: { vision: { model: "google/gemini-3.5-flash-lite" } },
    reviewer: { maxPerTask: 0 },
  });
  const { home, root, env } = fixture({ config, envValues: allKeys, withMagpie: false });
  const checks = doctor({ env, home, root, run: makeRun() });
  expect(statusOf(checks, "config.json")?.status).toBe("ok");
  expect(statusOf(checks, "magpie")).toBeUndefined();
  expect(checks.filter((check) => check.status === "failed")).toEqual([]);
});

privateRouteTest("the default config uses the private route, so a missing magpie block fails (k-public-seam-1)", () => {
  const { home, root, env } = fixture({ config: "{}", envValues: allKeys, withMagpie: false });
  expect(statusOf(doctor({ env, home, root, run: makeRun() }), "magpie")).toEqual({
    name: "magpie", status: "failed", reason: "absent from ~/.pi/agent/models.json",
  });
});
