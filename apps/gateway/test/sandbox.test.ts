// Proves the srt sandbox settings, fail-closed startup and denied paths, with real srt cases skipped when it is absent.
import { expect, test } from "bun:test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "../src/config";
import { startPi } from "../src/executor/pi";
import { SRT_BIN, buildSandboxSettings, piAuthLock, piTempDir, wrapCommand, writeSettingsFile } from "../src/executor/sandbox";
import type { TaskEvent, TaskHandle } from "../src/executor/types";
import { FIXED_LINES } from "../src/voice/fixed-lines";

const FAKE = join(import.meta.dir, "fixtures/fake-pi.ts");
const params = () => ({
  cwd: process.cwd(), root: process.cwd(), objective: "task text $(touch injected)", constraints: [], acceptance: [],
  env: { PATH: process.env.PATH, HOME: "/tmp/fake-home" },
});

async function result(handle: TaskHandle): Promise<Extract<TaskEvent, { type: "result" }>> {
  for await (const event of handle.events) if (event.type === "result") return event;
  throw new Error("executor closed without a result");
}

const exited = (child: ChildProcess) => new Promise<void>((resolve) => child.once("exit", () => resolve()));

test("default srt spawn uses generated settings, keeps task text off argv, and deletes settings on exit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ha-sbx-settings-"));
  let child: ChildProcess | undefined;
  let settingsPath = "";
  try {
    const task = { ...params(), cwd: tmpdir(), root: tmpdir() };
    const handle = startPi(task, {
      sandbox: "srt", settingsDir: dir, model: "fake/model", cancelWaitMs: 10, shutdownWaitMs: 50,
      spawn: (command, args, options) => {
        expect(command).toBe(SRT_BIN);
        // The gate in the child may run Bash without a card only under srt (s-sbx-3).
        expect((options.env as Record<string, string>).HOMEAGENT_SANDBOXED).toBe("1");
        expect((options.env as Record<string, string>).HOMEAGENT_OPEN).toBeUndefined();
        expect(args[0]).toBe("--settings");
        settingsPath = args[1]!;
        expect(args[2]).toBe("-c");
        expect(args[3]).toContain("'pi' '--mode' 'rpc'");
        expect(args[3]).toContain("pi-approval-ext.ts");
        expect(args.join(" ")).not.toContain(task.objective);
        const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
        expect(settings.filesystem.allowWrite).toEqual([
          realpathSync(task.root), piTempDir(task), { path: piAuthLock(task), literal: true },
        ]);
        expect(settings.filesystem.denyRead).toEqual(expect.arrayContaining([
          "/tmp/fake-home/.ssh", "/tmp/fake-home/.config/zsh", "/tmp/fake-home/.homeagent",
          "/tmp/fake-home/.aws", "/tmp/fake-home/.gnupg", join(task.cwd, "**/.env*"),
          "/tmp/fake-home/.config/gh", "/tmp/fake-home/.npmrc", "/tmp/fake-home/.netrc",
          "/tmp/fake-home/.config/gcloud", "/tmp/fake-home/.git-credentials",
        ]));
        expect(settings.network.allowedDomains).toEqual(config.executor.allowedDomains);
        expect(settings.network.allowLocalBinding).toBeUndefined();
        child = spawn(process.execPath, [FAKE], options);
        return child;
      },
    });
    expect((await result(handle)).ok).toBe(true);
    const done = exited(child!);
    await handle.cancel();
    await done;
    expect(existsSync(settingsPath)).toBe(false);
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) process.kill(-child.pid, "SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const language of ["en", "zh"] as const) {
  test(`missing srt fails closed with the fixed ${language} line and removes settings`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "ha-sbx-missing-"));
    const before = config.language;
    config.language = language;
    try {
      const handle = startPi(params(), { sandbox: "srt", settingsDir: dir, srtCommand: join(dir, "missing-srt") });
      const failed = await result(handle);
      expect(failed.ok).toBe(false);
      expect(failed.text).toStartWith(FIXED_LINES[language].sandboxStartFailed);
      // The executor never started, so the task layer may try it once more (s-quiet-1).
      expect(failed.startFailed).toBe(true);
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      config.language = before;
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("sandbox startup failure returns a failure without retrying Pi directly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ha-sbx-failed-"));
  let launches = 0;
  try {
    const handle = startPi(params(), {
      sandbox: "srt", settingsDir: dir,
      spawn: (_command, _args, options) => {
        launches++;
        return spawn(process.execPath, ["-e", "process.exit(1)"], options);
      },
    });
    expect((await result(handle)).text).toStartWith(FIXED_LINES[config.language].sandboxStartFailed);
    expect(launches).toBe(1);
    expect(readdirSync(dir)).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("gateway main checkout env files are denied independently of the task directory", () => {
  const gateway = fileURLToPath(new URL("../../../", import.meta.url));
  const main = dirname(execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
    cwd: gateway, encoding: "utf8",
  }).trim());
  const settings = buildSandboxSettings({ ...params(), cwd: tmpdir(), root: tmpdir() }, { allowedDomains: [] });
  expect(settings.filesystem.denyRead).toEqual(expect.arrayContaining([
    join(main, ".env*"), join(main, "**/.env*"),
  ]));
});

// One actual sandbox process proves the OS boundaries and that useful work still runs.
test.skipIf(!existsSync(SRT_BIN))("real srt denies outside writes, .env reads and unlisted domains; bun test and quoted argv work", async () => {
  const root = mkdtempSync(join(tmpdir(), "ha-sbx-real-"));
  const cwd = join(root, "worktree");
  const main = join(root, "main checkout");
  mkdirSync(main);
  execFileSync("git", ["init", "-q", main]);
  execFileSync("git", ["-C", main, "-c", "user.name=Sandbox Test", "-c", "user.email=sandbox@example.com",
    "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "fixture"]);
  execFileSync("git", ["-C", main, "worktree", "add", "-q", "-b", "task", cwd]);
  const protectedPaths = [
    join(main, ".env"), join(main, ".env.production"), join(main, "nested/deep/.env.local"),
    join(root, ".config/gh/hosts.yml"), join(root, ".npmrc"), join(root, ".netrc"),
    join(root, ".config/gcloud/application_default_credentials.json"),
  ];
  for (const path of protectedPaths) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "TEST_FIXTURE=1\n");
    expect(readFileSync(path, "utf8")).toBe("TEST_FIXTURE=1\n");
  }
  mkdirSync(join(cwd, "secrets"));
  writeFileSync(join(cwd, "secrets/.env"), "TEST_FIXTURE=1\n");
  writeFileSync(join(cwd, "smoke.test.ts"), 'import { test, expect } from "bun:test"; test("smoke", () => expect(1).toBe(1));\n');
  const task = { ...params(), cwd, root: cwd, env: { PATH: process.env.PATH, HOME: root, TMPDIR: root } };
  const file = writeSettingsFile(buildSandboxSettings(task, { allowedDomains: ["registry.npmjs.org"] }), root);
  const outside = join(root, "outside");
  const sentinel = "literal ' quote $(touch injected) `touch injected`";
  const script = [
    `if touch '${outside}' 2>/dev/null; then echo write=allowed; else echo write=denied; fi`,
    "if cat secrets/.env >/dev/null 2>&1; then echo env=readable; else echo env=denied; fi",
    ...protectedPaths.map((path, i) =>
      `if wc -c < '${path}' >/dev/null 2>&1; then echo secret${i}=readable; else echo secret${i}=denied; fi`),
    "curl -sS -m 10 -o /dev/null https://example.com 2>curl.txt; echo curl=$?",
    `bun test smoke.test.ts >bun.txt 2>&1; echo bun=$?`,
    'printf "argv=%s\\n" "$1"',
  ].join("; ");
  try {
    const launch = wrapCommand("/bin/sh", ["-c", script, "test", sentinel], file.path, task);
    const output = await run(launch.command, launch.args, cwd);
    expect(output.code).toBe(0);
    expect(output.stdout).toContain("write=denied");
    expect(output.stdout).toContain("env=denied");
    for (const [i] of protectedPaths.entries()) expect(output.stdout).toContain(`secret${i}=denied`);
    expect(readFileSync(join(cwd, "curl.txt"), "utf8")).toContain("403");
    expect(output.stdout).toContain("bun=0");
    expect(readFileSync(join(cwd, "bun.txt"), "utf8")).toContain("1 pass");
    expect(output.stdout).toContain(`argv=${sentinel}`);
    expect(existsSync(outside)).toBe(false);
    expect(existsSync(join(cwd, "injected"))).toBe(false);
  } finally {
    file.cleanup();
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);

function run(command: string, args: string[], cwd: string) {
  return new Promise<{ code: number | null; stdout: string }>((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout }));
  });
}

test("the Pi temp dir sits under the real path of TMPDIR (macOS /var is a link; a grant on it allows nothing)", () => {
  const base = mkdtempSync(join(tmpdir(), "ha-sbx-link-"));
  const link = `${base}-link`;
  symlinkSync(base, link);
  try {
    expect(piTempDir({ ...params(), env: { TMPDIR: link } }).startsWith(realpathSync(base))).toBe(true);
  } finally {
    rmSync(link, { force: true });
    rmSync(base, { recursive: true, force: true });
  }
});

test("the agent home is writable, and no path under it is denied a write (s-loop-1, r-libgit-1)", () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "ha-sbx-home-")));
  const library = join(home, "skill-lib");
  try {
    const task = { ...params(), cwd: home, root: home };
    const settings = buildSandboxSettings(task, { allowedDomains: [] });
    expect(settings.filesystem.allowWrite).toEqual([home, piTempDir(task)]);
    // The skill library's .git is the agent's like the rest of its home: no denyWrite entry under it.
    expect(settings.filesystem.denyWrite.find((entry) => String(entry).startsWith(library))).toBeUndefined();
    expect(JSON.stringify(settings.filesystem.denyWrite)).not.toContain("skill-lib");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test.skipIf(!existsSync(SRT_BIN))("real srt lets a task write the skill library and its .git in the agent home, and nothing outside the home", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ha-sbx-skill-")));
  const cwd = join(root, "home");
  const library = join(cwd, "skill-lib");
  mkdirSync(join(library, ".git"), { recursive: true });
  const task = { ...params(), cwd, root: cwd, env: { PATH: process.env.PATH, HOME: root, TMPDIR: root } };
  const file = writeSettingsFile(buildSandboxSettings(task, { allowedDomains: [] }), root);
  const script = [
    `if mkdir -p '${library}/skills/new' && echo ok > '${library}/skills/new/SKILL.md'; then echo skill=written; else echo skill=denied; fi`,
    `if touch '${library}/.git/evil' 2>/dev/null; then echo git=allowed; else echo git=denied; fi`,
    `if touch '${root}/outside' 2>/dev/null; then echo outside=allowed; else echo outside=denied; fi`,
  ].join("; ");
  try {
    const launch = wrapCommand("/bin/sh", ["-c", script], file.path, task);
    const output = await run(launch.command, launch.args, cwd);
    expect(output.stdout).toContain("skill=written");
    expect(output.stdout).toContain("git=allowed");
    expect(output.stdout).toContain("outside=denied");
    expect(readFileSync(join(library, "skills/new/SKILL.md"), "utf8")).toBe("ok\n");
    expect(existsSync(join(library, ".git/evil"))).toBe(true);
  } finally {
    file.cleanup();
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);
