// The LiveKit room server as its own process (k-lkserver-1): launchd runs this file as the job
// `com.homeagent.livekit` (ops/launchd.ts), beside the gateway so a gateway restart leaves both
// rooms up (design K10). It owns the start decision and the server's YAML; the key and secret
// reach the server only through its environment (`LIVEKIT_KEYS`), never a plist, a file or a log
// line. While the server runs, `runLivekit` also restarts it when the Mac's IPv4 addresses change
// (d-lkaddr-1), so a DHCP change costs the board one rejoin, not a rejoin loop. Callers: launchd
// and ops/livekit-run.test.ts, which replaces `exists` (planLivekit) and `readInterfaces` and
// `pollMs` (runLivekit).

import { existsSync } from "node:fs";
import { constants, networkInterfaces } from "node:os";
import { join } from "node:path";
import { resolveEnv } from "../config/env-store";
import { homeDir, writeAtomic } from "../config/store";

const MIN_SECRET = 32;
const DEFAULT_PORT = 7880;
/** Signal names to numbers (SIGKILL is 9); `constants.signals` has no string index signature. */
const SIGNAL_NUMBERS: Record<string, number> = constants.signals;
/** Interval between checks of the Mac's IPv4 addresses while the room server runs (d-lkaddr-1). */
const ADDR_POLL_MS = 30_000;

/** The shape of `networkInterfaces()`'s return, narrowed to the fields the guard reads (d-lkaddr-1). */
type Interfaces = Record<string, ReadonlyArray<{ address: string; family: string; internal: boolean }> | undefined>;

export type LivekitPlan =
  | { kind: "skip"; line: string }
  | {
      kind: "run";
      configPath: string;
      config: string;
      argv: string[];
      env: { PATH: string; HOME: string; LIVEKIT_KEYS: string };
    };

/** Caller: the program below. Pure: reads no file, starts no process; `exists` answers for the binary. */
export function planLivekit(
  env: Record<string, string | undefined>,
  home: string,
  exists: (path: string) => boolean,
): LivekitPlan {
  const url = env.LIVEKIT_URL;
  const key = env.LIVEKIT_API_KEY;
  const secret = env.LIVEKIT_API_SECRET;
  if (url === undefined || url === "" || key === undefined || key === "" || secret === undefined || secret === "") {
    return { kind: "skip", line: "livekit not started: LIVEKIT_URL, LIVEKIT_API_KEY and LIVEKIT_API_SECRET must be set" };
  }
  if (secret.length < MIN_SECRET) {
    // A LAN listener admits a speaker into the owner's conversation: a short secret starts no server.
    return { kind: "skip", line: "livekit not started: LIVEKIT_API_SECRET must be at least 32 characters" };
  }
  const bin = env.LIVEKIT_SERVER_BIN !== undefined && env.LIVEKIT_SERVER_BIN !== ""
    ? env.LIVEKIT_SERVER_BIN
    : join(home, "bin", "livekit-server");
  if (!exists(bin)) return { kind: "skip", line: `livekit not started: no livekit-server at ${bin}` };
  const named = new URL(url).port;
  const port = named === "" ? DEFAULT_PORT : Number(named);
  const configPath = join(home, "livekit.yaml");
  return {
    kind: "run",
    configPath,
    config: `port: ${port}
bind_addresses:
  - 0.0.0.0
rtc:
  tcp_port: ${port + 1}
  port_range_start: ${port + 2}
  port_range_end: ${port + 19}
  use_external_ip: false
`,
    argv: [bin, "--config", configPath],
    // JSON is YAML, so a key or secret holding ": ", " #", a leading "@" or only digits reaches the
    // server as the same string (the server parses LIVEKIT_KEYS as YAML, main.go:60-64).
    env: { PATH: env.PATH ?? "", HOME: env.HOME ?? "", LIVEKIT_KEYS: JSON.stringify({ [key]: secret }) },
  };
}

/**
 * Caller: the program below and its test. Exit 0 only after this program itself forwarded a SIGTERM or
 * SIGINT (k-lkserver-1 rev 2): a stop launchd asked for is not a failure. Any other end restarts the
 * job — an unasked exit 0 is 1, a code passes through, a signal death is 128 plus its number.
 */
export function livekitExitCode(forwarded: boolean, end: { exitCode: number | null; signalCode: string | number | null }): number {
  if (forwarded) return 0;
  const signal = end.signalCode;
  if (signal !== null) return 128 + (typeof signal === "number" ? signal : (SIGNAL_NUMBERS[signal] ?? 0));
  return end.exitCode === 0 ? 1 : (end.exitCode ?? 1);
}

/**
 * Every non-internal IPv4 address of the Mac, from all interfaces, de-duplicated and sorted
 * (d-lkaddr-1). IPv6 is left out: macOS rotates its temporary IPv6 addresses daily, which would
 * restart the server daily, and the board connects over IPv4. Tunnel addresses (Tailscale
 * 100.64.0.0/10) stay in: the server offers them too, and they rarely change.
 */
export function lanIpv4Addresses(interfaces: Interfaces): string[] {
  const addresses = Object.values(interfaces)
    .flatMap((entries) => entries ?? [])
    .filter((entry) => entry.family === "IPv4" && !entry.internal)
    .map((entry) => entry.address);
  return [...new Set(addresses)].sort();
}

/**
 * Caller: the program below (launchd's job) and the lead's hand proof, which replace `readInterfaces`
 * and `pollMs`. Starts the room server, then watches the Mac's IPv4 addresses: when the set changes
 * it kills the server (SIGKILL), this wrapper exits 137 — a guard kill is a signal death — and
 * launchd restarts the job, so the new server lists the current addresses as its ICE candidates
 * (d-lkaddr-1).
 */
export async function runLivekit(
  readInterfaces: () => Interfaces = networkInterfaces,
  pollMs = ADDR_POLL_MS,
): Promise<number> {
  const home = homeDir(process.env);
  const env = { ...resolveEnv(process.env), PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" };
  const plan = planLivekit(env, home, (path) => existsSync(path));
  if (plan.kind === "skip") {
    // Exit 0 keeps launchd (KeepAlive SuccessfulExit false) from restarting a server that cannot start.
    console.log(plan.line);
    return 0;
  }
  writeAtomic(plan.configPath, plan.config);
  // Before the spawn: an address that appears between the spawn and the snapshot would be in the
  // snapshot but not in the server's list, and would never cause a restart. The other order (the
  // snapshot misses an address the server then sees) costs one needless restart, which is
  // harmless. A wrapper started at boot before DHCP gets its LAN address only in the first check,
  // which restarts the server once (d-lkaddr-1).
  const start = lanIpv4Addresses(readInterfaces()).join(",");
  const child = Bun.spawn(plan.argv, { env: plan.env, stdout: "inherit", stderr: "inherit" });
  let forwarded = false;
  const timer = setInterval(() => {
    const now = lanIpv4Addresses(readInterfaces()).join(",");
    if (forwarded || now === start) return;
    clearInterval(timer);
    console.log(`livekit restarting: lan ipv4 changed (${start || "none"} -> ${now || "none"})`);
    // SIGKILL, not SIGTERM: with one SIGTERM livekit-server waits for every participant to leave,
    // and the gateway's two `homeagent` participants never do, so the server would keep serving
    // its stale address. The server keeps nothing on disk (d-lkaddr-1).
    child.kill("SIGKILL");
  }, pollMs);
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => {
      forwarded = true;
      clearInterval(timer);
      child.kill(signal);
    });
  }
  await child.exited;
  clearInterval(timer);
  return livekitExitCode(forwarded, { exitCode: child.exitCode, signalCode: child.signalCode });
}

if (import.meta.main) process.exit(await runLivekit());
