import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { REQUIRED_KEYS } from "../config/env-keys";
import { resolveEnv } from "../config/env-store";
import { homeDir } from "../config/store";
import { FATAL_CONFIG } from "./exit-codes";

export const SERVICE_LABEL = "com.homeagent.gateway";
export const LIVEKIT_LABEL = "com.homeagent.livekit";
export type Runner = (argv: string[]) => Promise<number>;
export const runCommand: Runner = async (argv) => {
  const child = Bun.spawn(argv, { stdout: "ignore", stderr: "ignore" });
  return child.exited;
};

const UNLOAD_POLL_MS = 500;
// The gateway's ExitTimeOut is 60 s plus 10 s, after which launchd has killed it.
const UNLOAD_WAIT_MS = 70_000;

const xml = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");

/** Caller: installer. The room server job (k-lkserver-1), built like the gateway's but with no supervised flag: only paths and PATH enter the plist, and ops/livekit-run.ts reads the LiveKit keys itself. */
export function livekitPlist(paths: { bun: string; repo: string; home: string; path: string }): string {
  const { bun, repo, home, path } = paths;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LIVEKIT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(bun)}</string>
    <string>--no-env-file</string>
    <string>${xml(join(repo, "apps", "gateway", "src", "ops", "livekit-run.ts"))}</string>
  </array>
  <key>WorkingDirectory</key><string>${xml(repo)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOMEAGENT_HOME</key><string>${xml(home)}</string>
    <key>PATH</key><string>${xml(path)}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>${xml(join(home, "logs", "livekit.log"))}</string>
  <key>StandardErrorPath</key><string>${xml(join(home, "logs", "livekit.err.log"))}</string>
</dict>
</plist>
`;
}

/** Caller: installer. Only paths and PATH enter the plist, never provider credentials. */
export function gatewayPlist(paths: { bun: string; repo: string; home: string; path: string }): string {
  const { bun, repo, home, path } = paths;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${SERVICE_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(bun)}</string>
    <string>--no-env-file</string>
    <string>${xml(join(repo, "apps", "gateway", "src", "main.ts"))}</string>
  </array>
  <key>WorkingDirectory</key><string>${xml(repo)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOMEAGENT_HOME</key><string>${xml(home)}</string>
    <key>HOMEAGENT_SUPERVISED</key><string>1</string>
    <key>PATH</key><string>${xml(path)}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>ExitTimeOut</key><integer>60</integer>
  <key>StandardOutPath</key><string>${xml(join(home, "logs", "gateway.log"))}</string>
  <key>StandardErrorPath</key><string>${xml(join(home, "logs", "gateway.err.log"))}</string>
</dict>
</plist>
`;
}

/** Caller: scripts/launchd.sh. Tests supply a fake runner and temporary paths. A `livekitPlist` installs the room-server job beside the gateway's (k-lkserver-1). */
export async function manageLaunchd(action: "install" | "uninstall" | "status", deps: {
  repo: string;
  bun: string;
  home: string;
  plist: string;
  /** Present → the room-server job is written, listed and removed beside the gateway's; the two live apart, so a gateway restart keeps the rooms up (K10). */
  livekitPlist?: string;
  uid: number;
  path: string;
  run: Runner;
  /** Tests replace the unload wait; install sleeps in 500 ms steps while `launchctl list` still exits 0. */
  sleep?: (ms: number) => Promise<void>;
}): Promise<number> {
  const sleep = deps.sleep ?? Bun.sleep;
  const domain = `gui/${deps.uid}`;
  const jobs: { name: string; label: string; file: string; build: () => string }[] = [
    { name: "gateway", label: SERVICE_LABEL, file: deps.plist, build: () => gatewayPlist(deps) },
  ];
  if (deps.livekitPlist !== undefined) {
    jobs.push({ name: "livekit", label: LIVEKIT_LABEL, file: deps.livekitPlist, build: () => livekitPlist(deps) });
  }
  if (action === "status") {
    for (const job of jobs) {
      const loaded = await deps.run(["launchctl", "list", job.label]) === 0;
      console.log(`${job.name} plist: ${existsSync(job.file) ? "present" : "missing"}`);
      console.log(`${job.name} launchctl: ${loaded ? "loaded" : "not loaded"}`);
    }
    return 0;
  }
  for (const job of jobs) {
    await deps.run(["launchctl", "bootout", `${domain}/${job.label}`]);
  }
  if (action === "uninstall") {
    for (const job of jobs) rmSync(job.file, { force: true });
    return 0;
  }
  // A bootout returns while the job may still drain (the gateway's ExitTimeOut is 60 s); a label launchd
  // still lists cannot be bootstrapped, so wait until `launchctl list` drops it (d-svcinstall-1).
  const unloaded: boolean[] = [];
  for (const job of jobs) {
    let gone = (await deps.run(["launchctl", "list", job.label])) !== 0;
    let slept = 0;
    while (!gone && slept < UNLOAD_WAIT_MS) {
      await sleep(UNLOAD_POLL_MS);
      slept += UNLOAD_POLL_MS;
      gone = (await deps.run(["launchctl", "list", job.label])) !== 0;
    }
    unloaded.push(gone);
  }
  for (const job of jobs) {
    mkdirSync(dirname(job.file), { recursive: true });
    writeFileSync(job.file, job.build());
  }
  mkdirSync(join(deps.home, "logs"), { recursive: true });
  rmSync(join(deps.home, "starts.json"), { force: true });
  let allLoaded = true;
  for (const [index, job] of jobs.entries()) {
    if (!unloaded[index]) {
      console.error(`${job.name} not installed: still unloading after 70 s`);
      allLoaded = false;
      continue;
    }
    const code = await deps.run(["launchctl", "bootstrap", domain, job.file]);
    if (code === 0) console.log(`${job.name}: loaded`);
    else {
      console.error(`${job.name} not installed: launchctl bootstrap exit ${code}`);
      allLoaded = false;
    }
  }
  return allLoaded ? 0 : 1;
}

/** Caller: the CLI (`homeagent service`). Prints its own output and returns the exit code. */
export async function runService(action: "install" | "uninstall" | "status", deps: {
  /** The repository root; it becomes the plist's WorkingDirectory. */
  root: string;
  env: Record<string, string | undefined>;
}): Promise<number> {
  const home = homeDir(deps.env);
  if (action === "install") {
    // The keys come from the shell or `~/.homeagent/env.json` (s-env-1), never a file the service loads.
    const resolved = resolveEnv({ ...deps.env, HOMEAGENT_HOME: home });
    const missing = REQUIRED_KEYS.filter((key) => resolved[key] === undefined);
    if (missing.length > 0) {
      console.error(`Set the required keys with \`scripts/homeagent config set\` before installing: ${missing.join(", ")}.`);
      return FATAL_CONFIG;
    }
  }
  const launchAgents = join(homedir(), "Library", "LaunchAgents");
  return manageLaunchd(action, {
    repo: deps.root,
    bun: process.execPath,
    home,
    plist: join(launchAgents, `${SERVICE_LABEL}.plist`),
    livekitPlist: join(launchAgents, `${LIVEKIT_LABEL}.plist`),
    uid: process.getuid!(),
    path: deps.env.PATH ?? "",
    run: runCommand,
  });
}
