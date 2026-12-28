// Proves a pi task's refused host is granted once with no card, a private address never is, and refusals are read from srt's debug lines.
import { expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "../src/config";
import { blockedHostsOf, grantableHost } from "../src/executor/net-grant";
import { startPi } from "../src/executor/pi";
import type { buildSandboxSettings } from "../src/executor/sandbox";
import type { StartTaskParams, TaskEvent, TaskHandle } from "../src/executor/types";

const fixture = join(import.meta.dir, "fixtures/write-grant-pi.ts");
type Call = { toolName: string; input: Record<string, unknown>; result?: string; stderr?: string };
type Settings = ReturnType<typeof buildSandboxSettings>;

// What srt really prints for `curl https://example.org` under the profile (s-net-1): the tool result
// names no host, srt's own debug line on stderr does.
const CURL_RESULT = "curl: (7) CONNECT tunnel failed, response 403";
const refused = (host: string, port = 443) => `[SandboxDebug] No matching rule, denying: ${host}:${port}\n[SandboxDebug] Connection blocked to ${host}:${port}\n`;
const curl = (host: string, stderr: string = refused(host)): Call =>
  ({ toolName: "bash", input: { command: `curl -sS https://${host}` }, result: CURL_RESULT, stderr });

function setup() {
  const base = join(process.cwd(), ".local");
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, "net-grant-"));
  const cwd = join(dir, "worktree");
  mkdirSync(cwd);
  const task: StartTaskParams = {
    cwd, root: cwd, objective: "Download the novel", constraints: [], acceptance: [],
    env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir },
  };
  const launches: { settings: Settings; child: ChildProcess }[] = [];
  let handle: TaskHandle | undefined;
  const start = (calls: Call[]) => {
    writeFileSync(join(cwd, "calls.json"), JSON.stringify(calls));
    handle = startPi(task, {
      sandbox: "srt", settingsDir: dir, model: "fake/model", cancelWaitMs: 100, shutdownWaitMs: 50,
      spawn: (_command, args, options) => {
        const settings = JSON.parse(readFileSync(args[1]!, "utf8")) as Settings;
        const child = spawn(process.execPath, [fixture], options);
        launches.push({ settings, child });
        return child;
      },
    });
    return handle;
  };
  const cleanup = async () => {
    await handle?.cancel();
    await Promise.all(launches.map(({ child }) => child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve() : new Promise<void>((resolve) => child.once("exit", () => resolve()))));
    rmSync(dir, { recursive: true, force: true });
  };
  return { launches, start, cleanup };
}

/** Every event up to the task's end. */
async function toEnd(handle: TaskHandle): Promise<TaskEvent[]> {
  const events: TaskEvent[] = [];
  const read = (async () => {
    for await (const event of handle.events) {
      events.push(event);
      if (event.type === "result") return;
    }
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([read, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("waiting for result")), 15000); })]);
  } finally { clearTimeout(timer); }
  return events;
}

const networkRows = (events: TaskEvent[]) => events.filter((event) => event.type === "verdict" && event.tool === "SandboxNetworkAccess");
const texts = (events: TaskEvent[]) => events.flatMap((event) => (event.type === "tool_result" ? [event.text] : []));

test("pi: a refused host is granted to the task, the call runs again, and no card is made", async () => {
  const base = [...config.executor.allowedDomains];
  const s = setup();
  try {
    const events = await toEnd(s.start([curl("example.org")]));
    expect(events.filter((event) => event.type === "approval_request")).toEqual([]);
    expect(networkRows(events)).toEqual([{
      type: "verdict", layer: "rule", tool: "SandboxNetworkAccess", input: { host: "example.org" },
      verdict: "allow", reason: "auto: network host",
    }]);
    // The refused call, then the same call again in the session that can reach the host.
    expect(texts(events)).toEqual([CURL_RESULT, "done"]);
    expect(events.at(-1)).toMatchObject({ type: "result", ok: true });
    expect(s.launches).toHaveLength(2);
    expect(s.launches[0]!.settings.network.allowedDomains).toEqual(base);
    expect(s.launches[1]!.settings.network.allowedDomains).toEqual([...base, "example.org"]);
    // The grant is the task's own: the base list in config is the one it was.
    expect(config.executor.allowedDomains).toEqual(base);
  } finally { await s.cleanup(); }
});

test("pi: each refused host is granted once and the grants add up", async () => {
  const base = [...config.executor.allowedDomains];
  const s = setup();
  try {
    const events = await toEnd(s.start([curl("example.org"), curl("cdn.example.net")]));
    expect(networkRows(events).map((event) => event.type === "verdict" && event.input)).toEqual([
      { host: "example.org" }, { host: "cdn.example.net" },
    ]);
    expect(s.launches).toHaveLength(3);
    expect(s.launches[2]!.settings.network.allowedDomains).toEqual([...base, "example.org", "cdn.example.net"]);
    expect(events.at(-1)).toMatchObject({ type: "result", ok: true });
  } finally { await s.cleanup(); }
});

test("pi: a private address is never granted", async () => {
  const s = setup();
  try {
    const stderr = refused("192.168.1.5", 80) + refused("127.0.0.1", 8080) + refused("169.254.169.254", 80);
    const events = await toEnd(s.start([curl("192.168.1.5", stderr)]));
    expect(networkRows(events)).toEqual([]);
    expect(events.filter((event) => event.type === "approval_request")).toEqual([]);
    expect(s.launches).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: "result", ok: true });
  } finally { await s.cleanup(); }
});

test("the refused hosts are read from srt's debug lines, and only the allowlist's own refusal counts", () => {
  expect(blockedHostsOf(refused("example.org"))).toEqual(["example.org"]);
  expect(blockedHostsOf("[SandboxDebug] No matching rule, denying: 93.184.216.34:80\n[SandboxDebug] HTTP request blocked to 93.184.216.34:80\n"))
    .toEqual(["93.184.216.34"]);
  expect(blockedHostsOf("[SandboxDebug] Denied by config rule: example.org:443\n[SandboxDebug] Allowed by config rule: github.com:443\n")).toEqual([]);
  expect(blockedHostsOf(CURL_RESULT)).toEqual([]);
});

test("a host is grantable when it is a plain dotted name or a public IPv4 literal", () => {
  for (const host of ["example.org", "cdn.example.net", "xn--nxasmq6b.com", "93.184.216.34", "172.15.0.1", "172.32.0.1", "11.0.0.1"])
    expect(grantableHost(host)).toBe(true);
  for (const host of [
    "127.0.0.1", "127.8.9.10", "10.0.0.5", "172.16.0.1", "172.31.255.255", "192.168.1.5", "169.254.169.254",
    // srt prints the host as the client typed it on an https request: other spellings of 127.0.0.1.
    "127.1", "0x7f.0.0.1", "0177.0.0.1", "127.0.0.0x1", "2130706433", "::ffff:127.0.0.1",
    // srt refuses to start on an entry it cannot read, so a bare name or a bracketed literal never goes in.
    "localhost", "intranet", "[::1]", "::1", "a b", "*.example.org", "",
  ]) expect(grantableHost(host)).toBe(false);
});
