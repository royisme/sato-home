// Tests for the two launchd jobs (k-lkserver-1, d-svcinstall-1): the gateway's plist is unchanged (golden), the
// livekit plist holds no key, install waits for each job to leave `launchctl list` before bootstrapping it and
// names the job that did not load, uninstall boots both out.
// Caller: bun test; every launchctl call goes through a fake runner, every sleep through a fake, and every path is
// temporary or fixture text.
import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { REQUIRED_KEYS } from "../config/env-keys";
import { FATAL_CONFIG } from "./exit-codes";
import { gatewayPlist, LIVEKIT_LABEL, livekitPlist, manageLaunchd, runService, SERVICE_LABEL } from "./launchd";

test("the service starts main.ts with --no-env-file: golden plist, absolute bun/repo/log paths, no keys", async () => {
  const plist = gatewayPlist({ bun: "/fixture/bin/bun", repo: "/fixture/repo & gateway", home: "/fixture/.homeagent", path: "/fixture/bin:/usr/bin:/bin" });
  expect(plist).toBe(await Bun.file(new URL("../../test/fixtures/gateway.plist", import.meta.url)).text());
  expect(plist).not.toMatch(/GEMINI_API_KEY|FISH_AUDIO_API_KEY|TELEGRAM_BOT_TOKEN/);
});

test("the livekit job runs livekit-run.ts with HOMEAGENT_HOME and PATH only, and no key value enters the plist", () => {
  const plist = livekitPlist({ bun: "/fixture/bin/bun", repo: "/fixture/repo & gateway", home: "/fixture/.homeagent", path: "/fixture/bin" });
  expect(plist).toContain(`<string>${LIVEKIT_LABEL}</string>`);
  expect(plist).toContain(`<string>/fixture/bin/bun</string>\n    <string>--no-env-file</string>\n    <string>/fixture/repo &amp; gateway/apps/gateway/src/ops/livekit-run.ts</string>`);
  expect(plist).toContain("<key>EnvironmentVariables</key>\n  <dict>\n    <key>HOMEAGENT_HOME</key><string>/fixture/.homeagent</string>\n    <key>PATH</key><string>/fixture/bin</string>\n  </dict>");
  expect(plist).not.toContain("HOMEAGENT_SUPERVISED");
  expect(plist).not.toContain("LIVEKIT_KEYS");
  expect(plist).not.toMatch(/GEMINI_API_KEY|FISH_AUDIO_API_KEY|TELEGRAM_BOT_TOKEN|LIVEKIT_API_(KEY|SECRET)/);
  expect(plist).toContain("<string>/fixture/.homeagent/logs/livekit.log</string>");
  expect(plist).toContain("<string>/fixture/.homeagent/logs/livekit.err.log</string>");
});

test("install refuses without the required keys and needs no .env file", async () => {
  const home = mkdtempSync(join(tmpdir(), "launchd-gate-"));
  const errors: string[] = [];
  const error = spyOn(console, "error").mockImplementation((line: string) => void errors.push(line));
  // The gate answers before launchd: a bootout here would stop the owner's live gateway.
  const spawn = spyOn(Bun, "spawn").mockImplementation(() => {
    throw new Error("the install gate must return before launchctl runs");
  });
  try {
    expect(await runService("install", { root: process.cwd(), env: { PATH: "", HOMEAGENT_HOME: home } })).toBe(FATAL_CONFIG);
    expect(spawn).not.toHaveBeenCalled();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(REQUIRED_KEYS.join(", "));
  } finally {
    error.mockRestore();
    spawn.mockRestore();
    rmSync(home, { recursive: true, force: true });
  }
});

test("install writes and bootstraps both plists after each list says gone, with no sleep; uninstall boots out both and removes both, also when unloaded and repeated", async () => {
  const home = mkdtempSync(join(tmpdir(), "launchd-"));
  const gateway = join(home, "gateway.plist");
  const livekit = join(home, "livekit.plist");
  const calls: string[][] = [];
  const sleeps: number[] = [];
  const deps = {
    home, plist: gateway, livekitPlist: livekit, repo: process.cwd(), bun: process.execPath, uid: 42, path: "",
    run: async (argv: string[]) => {
      calls.push(argv);
      return argv[1] === "bootstrap" ? 0 : 113; // bootout/list of an unloaded service: 113
    },
    sleep: async (ms: number) => { sleeps.push(ms); },
  };
  try {
    expect(await manageLaunchd("install", deps)).toBe(0);
    expect(calls).toEqual([
      ["launchctl", "bootout", `gui/42/${SERVICE_LABEL}`],
      ["launchctl", "bootout", `gui/42/${LIVEKIT_LABEL}`],
      ["launchctl", "list", SERVICE_LABEL],
      ["launchctl", "list", LIVEKIT_LABEL],
      ["launchctl", "bootstrap", "gui/42", gateway],
      ["launchctl", "bootstrap", "gui/42", livekit],
    ]);
    expect(sleeps).toEqual([]);
    expect(readFileSync(gateway, "utf8")).toContain(`<string>${SERVICE_LABEL}</string>`);
    expect(readFileSync(livekit, "utf8")).toContain(`<string>${LIVEKIT_LABEL}</string>`);

    calls.length = 0;
    expect(await manageLaunchd("uninstall", deps)).toBe(0);
    expect(existsSync(gateway)).toBe(false);
    expect(existsSync(livekit)).toBe(false);
    expect(await manageLaunchd("uninstall", deps)).toBe(0);
    expect(calls).toEqual([
      ["launchctl", "bootout", `gui/42/${SERVICE_LABEL}`],
      ["launchctl", "bootout", `gui/42/${LIVEKIT_LABEL}`],
      ["launchctl", "bootout", `gui/42/${SERVICE_LABEL}`],
      ["launchctl", "bootout", `gui/42/${LIVEKIT_LABEL}`],
    ]);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("install waits for a job still unloading: three 500 ms sleeps, and the bootstrap comes only after the fourth list", async () => {
  const home = mkdtempSync(join(tmpdir(), "launchd-"));
  const gateway = join(home, "gateway.plist");
  const livekit = join(home, "livekit.plist");
  const calls: string[][] = [];
  const sleeps: number[] = [];
  const logs: string[] = [];
  let gatewayLists = 0;
  const deps = {
    home, plist: gateway, livekitPlist: livekit, repo: process.cwd(), bun: process.execPath, uid: 42, path: "",
    run: async (argv: string[]) => {
      calls.push(argv);
      if (argv[1] === "list" && argv[2] === SERVICE_LABEL) return ++gatewayLists <= 3 ? 0 : 113;
      if (argv[1] === "list") return 113;
      return argv[1] === "bootstrap" ? 0 : 113;
    },
    sleep: async (ms: number) => { sleeps.push(ms); },
  };
  const log = spyOn(console, "log").mockImplementation((line: string) => void logs.push(line));
  try {
    expect(await manageLaunchd("install", deps)).toBe(0);
    expect(sleeps).toEqual([500, 500, 500]);
    let seen = 0;
    const fourthList = calls.findIndex(([, sub, label]) => sub === "list" && label === SERVICE_LABEL && ++seen === 4);
    const gatewayBootstrap = calls.findIndex(([, sub, , file]) => sub === "bootstrap" && file === gateway);
    expect(gatewayBootstrap).toBeGreaterThan(fourthList);
    expect(logs).toEqual(["gateway: loaded", "livekit: loaded"]);
  } finally {
    log.mockRestore();
    rmSync(home, { recursive: true, force: true });
  }
});

test("a job still listed after 70 s is not bootstrapped, the other job still is, and install exits 1", async () => {
  const home = mkdtempSync(join(tmpdir(), "launchd-"));
  const gateway = join(home, "gateway.plist");
  const livekit = join(home, "livekit.plist");
  const calls: string[][] = [];
  const sleeps: number[] = [];
  const errors: string[] = [];
  const deps = {
    home, plist: gateway, livekitPlist: livekit, repo: process.cwd(), bun: process.execPath, uid: 42, path: "",
    run: async (argv: string[]) => {
      calls.push(argv);
      if (argv[1] === "list" && argv[2] === SERVICE_LABEL) return 0; // the gateway never leaves the list
      if (argv[1] === "list") return 113;
      return argv[1] === "bootstrap" ? 0 : 113;
    },
    sleep: async (ms: number) => { sleeps.push(ms); },
  };
  const error = spyOn(console, "error").mockImplementation((line: string) => void errors.push(line));
  try {
    expect(await manageLaunchd("install", deps)).toBe(1);
    expect(sleeps.reduce((total, ms) => total + ms, 0)).toBe(70_000);
    expect(calls).not.toContainEqual(["launchctl", "bootstrap", "gui/42", gateway]);
    expect(calls).toContainEqual(["launchctl", "bootstrap", "gui/42", livekit]);
    expect(errors).toEqual(["gateway not installed: still unloading after 70 s"]);
  } finally {
    error.mockRestore();
    rmSync(home, { recursive: true, force: true });
  }
});

test("a bootstrap that fails is named by job, does not stop the next job, and install exits 1", async () => {
  const home = mkdtempSync(join(tmpdir(), "launchd-"));
  const gateway = join(home, "gateway.plist");
  const livekit = join(home, "livekit.plist");
  const logs: string[] = [];
  const errors: string[] = [];
  const deps = {
    home, plist: gateway, livekitPlist: livekit, repo: process.cwd(), bun: process.execPath, uid: 42, path: "",
    run: async (argv: string[]) => {
      if (argv[1] === "bootstrap" && argv[3] === livekit) return 5;
      return argv[1] === "bootstrap" ? 0 : 113;
    },
    sleep: async () => { throw new Error("no sleep: every list answers gone"); },
  };
  const log = spyOn(console, "log").mockImplementation((line: string) => void logs.push(line));
  const error = spyOn(console, "error").mockImplementation((line: string) => void errors.push(line));
  try {
    expect(await manageLaunchd("install", deps)).toBe(1);
    expect(logs).toEqual(["gateway: loaded"]);
    expect(errors).toEqual(["livekit not installed: launchctl bootstrap exit 5"]);
  } finally {
    log.mockRestore();
    error.mockRestore();
    rmSync(home, { recursive: true, force: true });
  }
});

test("status reports one pair of lines per job and always exits zero", async () => {
  const home = mkdtempSync(join(tmpdir(), "launchd-"));
  const gateway = join(home, "gateway.plist");
  const livekit = join(home, "livekit.plist");
  const output = spyOn(console, "log").mockImplementation(() => {});
  try {
    for (const present of [false, true]) {
      if (present) {
        writeFileSync(gateway, "installed");
        writeFileSync(livekit, "installed");
      }
      for (const loaded of [false, true]) {
        output.mockClear();
        const calls: string[][] = [];
        expect(await manageLaunchd("status", {
          home, plist: gateway, livekitPlist: livekit, repo: process.cwd(), bun: process.execPath, uid: 42, path: "",
          run: async (argv) => { calls.push(argv); return loaded ? 0 : 113; },
        })).toBe(0);
        expect(calls).toEqual([["launchctl", "list", SERVICE_LABEL], ["launchctl", "list", LIVEKIT_LABEL]]);
        expect(output.mock.calls).toEqual([
          [`gateway plist: ${present ? "present" : "missing"}`],
          [`gateway launchctl: ${loaded ? "loaded" : "not loaded"}`],
          [`livekit plist: ${present ? "present" : "missing"}`],
          [`livekit launchctl: ${loaded ? "loaded" : "not loaded"}`],
        ]);
      }
    }
  } finally { output.mockRestore(); rmSync(home, { recursive: true, force: true }); }
});

test("scripts/launchd.sh accepts status with a fake launchctl and an isolated home", async () => {
  const home = mkdtempSync(join(tmpdir(), "launchd-cli-"));
  writeFileSync(join(home, "launchctl"), "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"$HOME/calls\"\nexit 113\n", { mode: 0o755 });
  try {
    const child = Bun.spawn(["bash", "scripts/launchd.sh", "status"], {
      env: { ...process.env, HOME: home, HOMEAGENT_HOME: join(home, "data"), PATH: `${home}:${dirname(process.execPath)}:/usr/bin:/bin` },
      stdout: "pipe", stderr: "pipe",
    });
    expect(await child.exited).toBe(0);
    expect(await new Response(child.stdout).text()).toBe(
      "gateway plist: missing\ngateway launchctl: not loaded\nlivekit plist: missing\nlivekit launchctl: not loaded\n",
    );
    expect(await Bun.file(join(home, "calls")).text()).toBe(`list\n${LIVEKIT_LABEL}\n`);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
