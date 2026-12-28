// The lifecycle's crash window, restart notices and supervised housekeeping, without launchd or Telegram.
import { afterEach, expect, test } from "bun:test";
import { existsSync, lstatSync, lutimesSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { recentStarts, removeHomeLeftovers, restartLine, startLifecycle, type ExitMarker } from "./lifecycle";
import { manageLaunchd } from "./launchd";

const recovery = { resumed: 2, needsAttention: 3, killed: 9, failed: 0, expired: 0, held: 0 };
const dirs: string[] = [];
const temporaryHome = () => {
  mkdirSync(".local", { recursive: true });
  const home = mkdtempSync(join(process.cwd(), ".local", "ops-"));
  dirs.push(home);
  return home;
};
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

test("crash-loop counter drops starts outside the ten-minute window", () => {
  const now = 600_000;
  expect(recentStarts([0, 1, 300_000, 599_999], now)).toEqual([1, 300_000, 599_999]);
});

test("fifth start sends one stop line, bootouts through a fake runner; install resets starts", async () => {
  const home = temporaryHome();
  let now = 0;
  const sent: string[] = [];
  const commands: string[][] = [];
  const run = async (argv: string[]) => { commands.push(argv); return argv[1] === "list" ? 113 : 0; };
  const deps = {
    home, env: {}, supervised: true, now: () => now++, uid: 42, run, language: "en" as const,
    send: async (line: string) => { sent.push(line); }, onStage: () => {},
  };
  for (let start = 0; start < 4; start++) expect(await startLifecycle(deps)).toBeDefined();
  expect(commands).toEqual([]);
  expect(await startLifecycle(deps)).toBeUndefined();
  expect(sent).toEqual(["Gateway stopped: 5 starts in 10 minutes. Run scripts/launchd.sh install to start it again."]);
  expect(commands).toEqual([["launchctl", "bootout", "gui/42/com.homeagent.gateway"]]);
  const startsFile = join(home, "starts.json");
  const before = statSync(startsFile);
  const starts = readFileSync(startsFile, "utf8");
  expect(await startLifecycle(deps)).toBeUndefined();
  expect(readFileSync(startsFile, "utf8")).toBe(starts);
  expect(statSync(startsFile).ino).toBe(before.ino);
  expect(JSON.parse(starts)).toHaveLength(5);
  expect(sent.length).toBe(1);
  const install = { home, repo: process.cwd(), bun: process.execPath, plist: join(home, "agent.plist"), uid: 42, path: "test-path", run };
  await manageLaunchd("install", install);
  expect(commands.slice(-3)).toEqual([
    ["launchctl", "bootout", "gui/42/com.homeagent.gateway"],
    ["launchctl", "list", "com.homeagent.gateway"],
    ["launchctl", "bootstrap", "gui/42", install.plist],
  ]);
  expect(readFileSync(install.plist, "utf8")).toContain("<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>");
  await manageLaunchd("uninstall", install);
  expect(commands.at(-1)).toEqual(["launchctl", "bootout", "gui/42/com.homeagent.gateway"]);
  expect(await startLifecycle(deps)).toBeDefined();
  expect(JSON.parse(readFileSync(join(home, "starts.json"), "utf8"))).toHaveLength(1);
});

test("first start is silent, signal and watchdog markers become the next restart reason", async () => {
  const home = temporaryHome();
  const sent: string[] = [];
  const deps = { home, env: {}, supervised: true, now: () => 1000, language: "en" as const, send: async (line: string) => { sent.push(line); }, onStage: () => {} };
  const first = (await startLifecycle(deps))!;
  await first.announce(recovery);
  expect(sent).toEqual([]);
  first.markExit("SIGTERM");
  const marker = JSON.parse(readFileSync(join(home, "last-exit.json"), "utf8")) as ExitMarker;
  expect(marker).toEqual({ reason: "SIGTERM", at: 1000 });
  const second = (await startLifecycle(deps))!;
  await second.announce(recovery);
  expect(sent).toEqual(["restarted: SIGTERM, 2 tasks resumed, 3 needs attention"]);
  second.markExit("watchdog: sqlite, telegram");
  await (await startLifecycle(deps))!.announce(recovery);
  expect(sent.at(-1)).toBe("restarted: watchdog: sqlite, telegram, 2 tasks resumed, 3 needs attention");
  // No handler ran between these starts: the running marker identifies an unclean exit.
  await (await startLifecycle(deps))!.announce({ ...recovery, resumed: 0, needsAttention: 0 });
  expect(sent.at(-1)).toBe("restarted: unclean exit (crash or SIGKILL), 0 tasks resumed, 0 needs attention");
});

test("a supervised start clears old orderly run records without a restart notice", async () => {
  const home = temporaryHome();
  for (const pid of [1, 2, 3]) {
    writeFileSync(join(home, `run-${pid}.json`), JSON.stringify({ startedAt: pid, status: "exited" }));
  }
  writeFileSync(join(home, "last-exit.json"), JSON.stringify({ reason: "SIGTERM", at: 999 }));
  const sent: string[] = [];
  const lifecycle = await startLifecycle({
    home, env: {}, supervised: true, now: () => 1000, language: "en", onStage: () => {},
    send: async (line) => { sent.push(line); },
  });
  await lifecycle!.announce({ ...recovery, resumed: 0, needsAttention: 0 });
  expect(sent).toEqual([]);
  expect(readdirSync(home).sort()).toEqual(["last-exit.json", "starts.json"]);
});

test("repair reason is appended to the same restart message", async () => {
  const repaired = { from: "backup" as const, path: "config.broken.json", issue: "voice.stt.model" };
  const line = restartLine({ reason: "watchdog: executor", at: 0 }, recovery, "en", repaired)!;
  expect(line).toContain("restarted: watchdog: executor, 2 tasks resumed, 3 needs attention");
  expect(line).toContain("voice.stt.model");
  expect(line).toContain("safe mode");
  expect(line).not.toContain("\n");
  const home = temporaryHome();
  const sent: string[] = [];
  const deps = { home, env: {}, supervised: true, language: "en" as const, send: async (text: string) => { sent.push(text); }, onStage: () => {} };
  (await startLifecycle(deps))!.markExit("watchdog: executor");
  await (await startLifecycle({ ...deps, repaired }))!.announce(recovery);
  expect(sent).toEqual([line]);
});

test("manual starts never count, bootout or write exit markers, even with supervised state", async () => {
  const home = temporaryHome();
  const startsFile = join(home, "starts.json");
  const calls: string[][] = [];
  const deps = {
    home, env: {}, supervised: false, now: () => 1000, language: "en" as const,
    run: async (argv: string[]) => { calls.push(argv); return 0; },
    send: async () => {}, onStage: () => {},
  };
  for (let i = 0; i < 6; i++) expect(await startLifecycle(deps)).toBeDefined();
  expect(existsSync(startsFile)).toBe(false);
  const full = JSON.stringify([996, 997, 998, 999, 1000]);
  writeFileSync(startsFile, full);
  for (let i = 0; i < 6; i++) expect(await startLifecycle(deps)).toBeDefined();
  expect(readFileSync(startsFile, "utf8")).toBe(full);
  const marker = join(home, "last-exit.json");
  const lifecycle = (await startLifecycle(deps))!;
  lifecycle.markExit("SIGTERM");
  expect(existsSync(marker)).toBe(false);
  const previous = JSON.stringify({ reason: "watchdog: executor", at: 999 });
  writeFileSync(marker, previous);
  const sent: string[] = [];
  const manual = (await startLifecycle({ ...deps, send: async (line) => { sent.push(line); } }))!;
  manual.markExit("SIGINT");
  await manual.announce(recovery);
  expect(readFileSync(marker, "utf8")).toBe(previous);
  expect(sent).toEqual([]);
  expect(calls).toEqual([]);
});

test("home cleanup removes only obsolete regular files and preserves current state byte for byte", () => {
  const home = temporaryHome();
  const obsolete = [
    "goal.sqlite-wal", "goal.sqlite-shm", "canary.sqlite", "canary.sqlite-wal", "canary.sqlite-shm",
    "verify/goal.json", "verify/skill.json", "verify/reclaim.json",
  ];
  const retained = [
    "env.json", "config.json", "starts.json", "last-exit.json", "tick.json", "devices.json", "canary.json",
    "verify/canary.json", "verify/runs.json", "verify/canary.sqlite", "tls/device.crt", "backups/config-1.json",
  ];
  for (const name of [...obsolete, ...retained]) {
    const path = join(home, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `fixture: ${name}\n`);
  }
  removeHomeLeftovers(home);
  for (const name of obsolete) expect(existsSync(join(home, name))).toBe(false);
  for (const name of retained) expect(readFileSync(join(home, name))).toEqual(Buffer.from(`fixture: ${name}\n`));
});

test("home cleanup does not follow a verifier directory symlink", () => {
  const home = temporaryHome();
  const target = temporaryHome();
  const verify = join(home, "verify");
  symlinkSync(target, verify);
  writeFileSync(join(target, "goal.json"), "outside the home");
  removeHomeLeftovers(home);
  expect(lstatSync(verify).isSymbolicLink()).toBe(true);
  expect(readFileSync(join(target, "goal.json"), "utf8")).toBe("outside the home");
});

test("only a supervised start cleans obsolete home files", async () => {
  const home = temporaryHome();
  const leftover = join(home, "goal.sqlite-wal");
  writeFileSync(leftover, "obsolete");
  const deps = { home, env: {}, language: "en" as const, onStage: () => {}, send: async () => {} };
  expect(await startLifecycle({ ...deps, supervised: false })).toBeDefined();
  expect(existsSync(leftover)).toBe(true);
  expect(await startLifecycle({ ...deps, supervised: true })).toBeDefined();
  expect(existsSync(leftover)).toBe(false);
});

test("scratch cleanup removes only matching real directories older than six hours", () => {
  const parent = temporaryHome();
  const base = "home.test";
  const home = join(parent, base);
  mkdirSync(home);
  const removed = [
    `${base}-canary-repo-aB3dE9`, `${base}-verify-skill-native-FLImIC-skill-b-repo-aWnQjl`,
    `${base}-verify-skill-native-FLImIC`,
  ];
  const nearMisses = [
    `${base}-canary-repo-notes`, `${base}-verify`, `${base}2-canary-repo-aB3dE9`, "homeXtest-canary-repo-aB3dE9",
  ];
  const young = `${base}-canary-repo-Zz9Zz9`;
  const boundary = `${base}-canary-repo-Ll0Ll0`;
  const file = `${base}-canary-repo-qQ1qQ1`;
  const link = `${base}-canary-repo-sS1sS1`;
  const target = temporaryHome();
  const hour = 60 * 60_000;
  const now = Date.UTC(2026, 10, 30);
  const old = new Date(now - 7 * hour);
  for (const name of [...removed, ...nearMisses, young, boundary]) mkdirSync(join(parent, name));
  writeFileSync(join(parent, removed[0]!, "scratch.txt"), "scratch");
  writeFileSync(join(parent, file), "not a directory");
  symlinkSync(target, join(parent, link));
  for (const name of [...removed, ...nearMisses, file]) utimesSync(join(parent, name), old, old);
  lutimesSync(join(parent, link), old, old);
  utimesSync(target, old, old);
  for (const [name, age] of [[young, 1], [boundary, 6]] as const) {
    const at = new Date(now - age * hour);
    utimesSync(join(parent, name), at, at);
  }
  removeHomeLeftovers(home, now);
  expect(readdirSync(parent).sort()).toEqual([base, ...nearMisses, young, boundary, file, link].sort());
  expect(lstatSync(join(parent, link)).isSymbolicLink()).toBe(true);
  expect(existsSync(target)).toBe(true);
});

for (const corrupt of ["{broken", "null", "{}"] ) {
  test(`corrupt lifecycle JSON counts as empty: ${corrupt}`, async () => {
    const home = temporaryHome();
    writeFileSync(join(home, "starts.json"), corrupt);
    writeFileSync(join(home, "last-exit.json"), corrupt);
    const sent: string[] = [];
    const lifecycle = await startLifecycle({
      home, env: {}, supervised: true, now: () => 1000, language: "en" as const, onStage: () => {},
      run: async () => { throw new Error("must not bootout"); },
      send: async (line) => { sent.push(line); },
    });
    expect(lifecycle).toBeDefined();
    expect(JSON.parse(readFileSync(join(home, "starts.json"), "utf8"))).toEqual([1000]);
    await lifecycle!.announce(recovery);
    expect(sent).toEqual([]);
  });
}

test("a planned SIGTERM restart with no task behind it sends nothing; a crash or a resumed task still does", () => {
  const none = { ...recovery, resumed: 0, needsAttention: 0 };
  expect(restartLine({ reason: "SIGTERM", at: 0 }, none, "en")).toBeUndefined();
  expect(restartLine({ reason: "SIGTERM", at: 0 }, recovery, "en")).toContain("2 tasks resumed");
  expect(restartLine({ reason: "unclean exit (crash or SIGKILL)", at: 0 }, none, "en")).toContain("restarted:");
});

test("the gateway's own update restart with no task behind it sends nothing", () => {
  expect(restartLine({ reason: "self restart to abc123", at: 0 }, { ...recovery, resumed: 0, needsAttention: 0 }, "en")).toBeUndefined();
});
