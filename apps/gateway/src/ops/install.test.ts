// Proves the install script runs its steps in order and stops with a clear line on a failed install, build or
// doctor, a healthz timeout or a git worktree. r-webdrop-1: real temp repository roots show that the chat app
// is built into a staging directory, that `apps/webui/dist` is untouched until both gates pass, that the old
// hashed assets are kept, and that a failed strict doctor rolls `dist` back.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OLD_LAUNCHD_LABEL, type RunnerResult } from "./doctor";
import { HEALTHZ_URL, install, type InstallRunner } from "./install";

/** Doctor output of a healthy checkout. */
const DOCTOR_OK = [
  "ok bun — found on PATH",
  "ok pnpm — found on PATH",
  "ok node_modules/.bin/srt — present",
  "ok apps/webui/dist — present",
  "ok worktree — not a worktree",
  `ok ${OLD_LAUNCHD_LABEL} — not loaded`,
].join("\n");
const ok: RunnerResult = { code: 0, stdout: DOCTOR_OK };
/** A doctor run with one line changed to a failure; doctor.ts exits 1 when any line failed. */
const failing = (name: string, reason: string): RunnerResult => ({
  code: 1,
  stdout: `${DOCTOR_OK.split("\n").filter((line) => !line.startsWith(`ok ${name} —`)).join("\n")}\nfailed ${name} — ${reason}\n`,
});
/** The index.html a real `vite build` of apps/webui writes, with the token slot and the /webui/ asset base. */
const BUILT_HTML = '<script>window.__HA_TOKEN__="__TOKEN__"</script><script type="module" src="/webui/assets/index-new.js"></script>';
const OLD_HTML = '<script>window.__HA_TOKEN__="__TOKEN__"</script><script type="module" src="/webui/assets/index-old.js"></script>';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A temp repository root; with `built`, an existing `apps/webui/dist` holding the old bundle. */
const repo = (built = true) => {
  const root = mkdtempSync(join(tmpdir(), "install-root-"));
  roots.push(root);
  const webui = join(root, "apps", "webui");
  mkdirSync(webui, { recursive: true });
  if (built) {
    mkdirSync(join(webui, "dist", "assets"), { recursive: true });
    writeFileSync(join(webui, "dist", "index.html"), OLD_HTML);
    writeFileSync(join(webui, "dist", "assets", "index-old.js"), "old");
  }
  return { root, webui, dist: join(webui, "dist") };
};

/** A scripted environment: every command answers from `over`, every call is recorded with temp paths named. */
const makeDeps = (over: {
  root?: string;
  git?: { gitDir?: string; commonDir?: string; code?: number };
  /** One answer per doctor run, in order: the pre-switch gate, then the strict one. */
  doctors?: RunnerResult[];
  installExit?: number;
  buildExit?: number;
  builtHtml?: string;
  oldLabelList?: number;
  bootoutExit?: number;
  launchdInstallExit?: number;
  launchdStatus?: string;
  curl?: { code: number; stdout: string };
} = {}) => {
  const root = over.root ?? repo().root;
  const webui = join(root, "apps", "webui");
  const calls: string[][] = [];
  const lines: string[] = [];
  const doctors = [...(over.doctors ?? [ok, ok])];
  /** What `apps/webui/dist/index.html` held when each doctor ran. */
  const distAtDoctor: string[] = [];
  let clock = 0;
  let stage = "";
  const run: InstallRunner = async (argv) => {
    calls.push(argv.map((part) => (part === stage && stage !== "" ? "<stage>" : part === webui ? "<webui>" : part)));
    if (argv[0] === "git") {
      const git = over.git ?? {};
      return {
        code: git.code ?? 0,
        stdout: `${argv[2] === "--git-dir" ? git.gitDir ?? "/repo/.git" : git.commonDir ?? "/repo/.git"}\n`,
      };
    }
    if (argv[0] === "bun" && argv[1] === "scripts/doctor.ts") {
      const index = join(webui, "dist", "index.html");
      distAtDoctor.push(existsSync(index) ? readFileSync(index, "utf8") : "absent");
      return doctors.shift() ?? ok;
    }
    if (argv[0] === "bun" && argv[1] === "install") return { code: over.installExit ?? 0, stdout: "" };
    if (argv[0] === "pnpm" && argv[3] === "install") return { code: 0, stdout: "" };
    if (argv[0] === "pnpm" && argv[4] === "vite") {
      stage = argv[7]!;
      calls[calls.length - 1] = argv.map((part) => (part === stage ? "<stage>" : part === webui ? "<webui>" : part));
      mkdirSync(join(stage, "assets"), { recursive: true });
      writeFileSync(join(stage, "index.html"), over.builtHtml ?? BUILT_HTML);
      writeFileSync(join(stage, "assets", "index-new.js"), "new");
      return { code: over.buildExit ?? 0, stdout: "" };
    }
    if (argv[0] === "launchctl" && argv[1] === "list") return { code: over.oldLabelList ?? 113, stdout: "" };
    if (argv[0] === "launchctl" && argv[1] === "bootout") return { code: over.bootoutExit ?? 0, stdout: "" };
    if (argv[0] === "bash" && argv[2] === "install") return { code: over.launchdInstallExit ?? 0, stdout: "" };
    if (argv[0] === "bash" && argv[2] === "status") {
      return { code: 0, stdout: over.launchdStatus ?? "plist: present\nlaunchctl: loaded\n" };
    }
    if (argv[0] === "curl") return over.curl ?? { code: 0, stdout: "200" };
    throw new Error(`unexpected command: ${argv.join(" ")}`);
  };
  return {
    calls, lines, distAtDoctor, webui,
    deps: {
      home: "/fixture/.homeagent",
      uid: 42,
      run,
      root,
      log: (line: string) => lines.push(line),
      now: () => clock,
      sleep: async (ms: number) => { clock += ms; },
    },
  };
};

/** Deep helper: bun's indexOf/toContain compare arrays by reference. */
const deepIndex = (calls: string[][], argv: string[]): number =>
  calls.findIndex((call) => call.length === argv.length && call.every((part, i) => part === argv[i]));
/** Nothing but `dist` (no staging or backup directory) is left under apps/webui. */
const onlyDist = (webui: string) => readdirSync(webui).filter((name) => name !== "dist");

/** The calls through the pre-switch doctor. */
const THROUGH_PRE_DOCTOR = [
  ["git", "rev-parse", "--git-dir"],
  ["git", "rev-parse", "--git-common-dir"],
  ["bun", "install", "--frozen-lockfile"],
  ["pnpm", "--dir", "<webui>", "install", "--frozen-lockfile"],
  ["pnpm", "--dir", "<webui>", "exec", "vite", "build", "--outDir", "<stage>"],
  ["bun", "scripts/doctor.ts"],
];

test("happy path: install, staged build, doctor, switch, old label, strict doctor, launchd, healthz", async () => {
  const { calls, lines, distAtDoctor, webui, deps } = makeDeps();
  expect(await install(deps)).toBe(0);
  expect(calls).toEqual([
    ...THROUGH_PRE_DOCTOR,
    ["launchctl", "list", OLD_LAUNCHD_LABEL],
    ["bun", "scripts/doctor.ts"],
    ["bash", "scripts/launchd.sh", "install"],
    ["bash", "scripts/launchd.sh", "status"],
    ["curl", "--max-time", "3", "-s", "-o", "/dev/null", "-w", "%{http_code}", HEALTHZ_URL],
  ]);
  // The first doctor sees the old bundle, the strict one the new.
  expect(distAtDoctor).toEqual([OLD_HTML, BUILT_HTML]);
  expect(readFileSync(join(webui, "dist", "index.html"), "utf8")).toBe(BUILT_HTML);
  // The old hashed asset is kept beside the new one for a gateway still holding the old index.html.
  expect(readdirSync(join(webui, "dist", "assets")).sort()).toEqual(["index-new.js", "index-old.js"]);
  expect(readFileSync(join(webui, "dist", "assets", "index-old.js"), "utf8")).toBe("old");
  expect(onlyDist(webui)).toEqual([]);
  expect(lines.at(-1)).toBe("install: gateway healthy");
});

test("a first install with no dist yet switches the staged build in", async () => {
  const { root } = repo(false);
  const { webui, deps } = makeDeps({ root, doctors: [failing("apps/webui/dist", "absent (bun run webui:build)"), ok] });
  expect(await install(deps)).toBe(0);
  expect(readFileSync(join(webui, "dist", "index.html"), "utf8")).toBe(BUILT_HTML);
  expect(onlyDist(webui)).toEqual([]);
});

test("a pre-switch doctor failure leaves dist and its old asset intact and removes the staging directory", async () => {
  const { calls, lines, webui, deps } = makeDeps({ doctors: [failing("bun", "not found on PATH")] });
  expect(await install(deps)).toBe(1);
  expect(calls).toEqual(THROUGH_PRE_DOCTOR);
  expect(lines).toContain("failed bun — not found on PATH");
  expect(lines.at(-1)).toBe("install: stopping: 1 failed doctor check(s) above; fix and run again");
  expect(readFileSync(join(webui, "dist", "index.html"), "utf8")).toBe(OLD_HTML);
  expect(readdirSync(join(webui, "dist", "assets"))).toEqual(["index-old.js"]);
  expect(onlyDist(webui)).toEqual([]);
});

test("a non-zero pre-switch doctor exit with no failed line stops the install", async () => {
  const { calls, lines, webui, deps } = makeDeps({ doctors: [{ code: 2, stdout: "ok bun — found on PATH\n" }] });
  expect(await install(deps)).toBe(1);
  expect(calls).toEqual(THROUGH_PRE_DOCTOR);
  expect(lines.at(-1)).toBe("install: stopping: doctor exited 2; fix and run again");
  expect(readFileSync(join(webui, "dist", "index.html"), "utf8")).toBe(OLD_HTML);
});

for (const [missing, html] of [
  ["__TOKEN__", '<script type="module" src="/webui/assets/index-new.js"></script>'],
  ["/webui/assets/", '<script>window.__HA_TOKEN__="__TOKEN__"</script><script type="module" src="/assets/index-new.js"></script>'],
] as const) {
  test(`a staged build without ${missing} fails before the doctor and leaves dist intact`, async () => {
    const { calls, lines, webui, deps } = makeDeps({ builtHtml: html });
    expect(await install(deps)).toBe(1);
    expect(calls).toEqual(THROUGH_PRE_DOCTOR.slice(0, 5));
    expect(lines.at(-1)).toBe(`install: the staged chat app build lacks ${missing} in index.html; apps/webui/dist is unchanged`);
    expect(readFileSync(join(webui, "dist", "index.html"), "utf8")).toBe(OLD_HTML);
    expect(readdirSync(join(webui, "dist", "assets"))).toEqual(["index-old.js"]);
    expect(onlyDist(webui)).toEqual([]);
  });
}

test("a failed bun install or build stops before the doctor", async () => {
  const noInstall = makeDeps({ installExit: 1 });
  expect(await install(noInstall.deps)).toBe(1);
  expect(noInstall.calls).toEqual(THROUGH_PRE_DOCTOR.slice(0, 3));
  expect(noInstall.lines.at(-1)).toBe("install: bun install failed");

  const noBuild = makeDeps({ buildExit: 1 });
  expect(await install(noBuild.deps)).toBe(1);
  expect(noBuild.calls).toEqual(THROUGH_PRE_DOCTOR.slice(0, 5));
  expect(noBuild.lines.at(-1)).toBe("install: the chat app build failed");
  expect(readFileSync(join(noBuild.webui, "dist", "index.html"), "utf8")).toBe(OLD_HTML);
  expect(onlyDist(noBuild.webui)).toEqual([]);
});

test("a loaded old label passes the pre-switch gate, is booted out, and the strict doctor then passes", async () => {
  const { calls, deps } = makeDeps({ oldLabelList: 0, doctors: [failing(OLD_LAUNCHD_LABEL, "loaded"), ok] });
  expect(await install(deps)).toBe(0);
  const bootout = deepIndex(calls, ["launchctl", "bootout", `gui/42/${OLD_LAUNCHD_LABEL}`]);
  expect(bootout).toBe(deepIndex(calls, ["launchctl", "list", OLD_LAUNCHD_LABEL]) + 1);
  expect(bootout).toBeLessThan(calls.findLastIndex((call) => call[1] === "scripts/doctor.ts"));
  expect(bootout).toBeLessThan(deepIndex(calls, ["bash", "scripts/launchd.sh", "install"]));

  const notLoaded = makeDeps({ oldLabelList: 113 });
  expect(await install(notLoaded.deps)).toBe(0);
  expect(notLoaded.calls.some((argv) => argv[1] === "bootout")).toBe(false);
});

test("a failed strict doctor rolls dist back to the previous bundle and never touches launchd", async () => {
  const { calls, lines, webui, deps } = makeDeps({ doctors: [ok, failing("apps/webui/dist", "absent (bun run webui:build)")] });
  expect(await install(deps)).toBe(1);
  expect(lines.at(-1)).toBe("install: stopping: 1 failed doctor check(s) above; fix and run again; apps/webui/dist is back to the previous build");
  expect(readFileSync(join(webui, "dist", "index.html"), "utf8")).toBe(OLD_HTML);
  expect(readdirSync(join(webui, "dist", "assets"))).toEqual(["index-old.js"]);
  expect(onlyDist(webui)).toEqual([]);
  expect(calls.some((argv) => argv[0] === "bash")).toBe(false);

  // A non-zero strict exit with only ok lines rolls back too, and so does a failed bootout.
  const silent = makeDeps({ doctors: [ok, { code: 1, stdout: DOCTOR_OK }] });
  expect(await install(silent.deps)).toBe(1);
  expect(silent.lines.at(-1)).toBe("install: stopping: doctor exited 1; fix and run again; apps/webui/dist is back to the previous build");
  expect(readFileSync(join(silent.webui, "dist", "index.html"), "utf8")).toBe(OLD_HTML);
  const bootout = makeDeps({ oldLabelList: 0, bootoutExit: 1 });
  expect(await install(bootout.deps)).toBe(1);
  expect(readFileSync(join(bootout.webui, "dist", "index.html"), "utf8")).toBe(OLD_HTML);
  expect(bootout.lines.at(-1)).toBe(`install: launchctl bootout ${OLD_LAUNCHD_LABEL} failed; apps/webui/dist is back to the previous build`);
});

test("a launchd status of not loaded runs scripts/launchd.sh install a second time", async () => {
  const { calls, deps } = makeDeps({ launchdStatus: "plist: present\nlaunchctl: not loaded\n" });
  expect(await install(deps)).toBe(0);
  expect(calls.filter((argv) => argv[0] === "bash" && argv[2] === "install")).toEqual([
    ["bash", "scripts/launchd.sh", "install"],
    ["bash", "scripts/launchd.sh", "install"],
  ]);
  expect(deepIndex(calls, ["bash", "scripts/launchd.sh", "status"])).toBeLessThan(
    calls.findLastIndex((call) => call[0] === "bash" && call[2] === "install"),
  );
});

test("a healthz timeout exits 1 with the last 30 lines of the gateway error log", async () => {
  const home = mkdtempSync(join(tmpdir(), "install-"));
  mkdirSync(join(home, "logs"), { recursive: true });
  writeFileSync(join(home, "logs", "gateway.err.log"), Array.from({ length: 45 }, (_, i) => `err-${i + 1}`).join("\n") + "\n");
  const { calls, lines, deps } = makeDeps({ curl: { code: 7, stdout: "000" } });
  try {
    expect(await install({ ...deps, home })).toBe(1);
    // The poll ran until the 60 s deadline (attempts at t=0,1s,...,60s), then gave up.
    expect(calls.filter((argv) => argv[0] === "curl").length).toBe(61);
    const header = lines.findIndex((line) => line.startsWith(`install: no 200 from ${HEALTHZ_URL}`));
    expect(header).toBeGreaterThanOrEqual(0);
    expect(lines[header]).toContain(join(home, "logs", "gateway.err.log"));
    expect(lines.slice(header + 1)).toEqual(Array.from({ length: 30 }, (_, i) => `err-${i + 16}`));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a git worktree is refused with a clear line before anything runs", async () => {
  const { calls, lines, deps } = makeDeps({
    git: { gitDir: "/repo/.git/worktrees/wt", commonDir: "/repo/.git" },
  });
  expect(await install(deps)).toBe(1);
  expect(calls).toEqual([
    ["git", "rev-parse", "--git-dir"],
    ["git", "rev-parse", "--git-common-dir"],
  ]);
  expect(lines).toEqual([
    "install: refusing to install: this checkout is a git worktree (git-dir differs from common-dir); install from the main checkout",
  ]);
});