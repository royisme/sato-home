// Tests for the room-server start decision, exit rule and restart-guard address rule
// (k-lkserver-1 rev 2, d-lkaddr-1): every skip line, the YAML, the child environment, the exit code,
// and which IPv4 addresses count as the Mac's LAN set. Caller: bun test; nothing here starts a
// process or reads a real home — `exists` is a fake and the secret is fixture text built inline.
import { expect, test } from "bun:test";
import { networkInterfaces } from "node:os";
import { lanIpv4Addresses, livekitExitCode, planLivekit } from "./livekit-run";

const SECRET = "0123456789abcdef0123456789abcdef"; // exactly 32: the shortest secret that may run
const BASE = { LIVEKIT_URL: "ws://10.0.0.95:17880", LIVEKIT_API_KEY: "devkey2", LIVEKIT_API_SECRET: SECRET, PATH: "/fixture/bin", HOME: "/fixture/home" };
const noFile = () => { throw new Error("a skip plan reads no file"); };

test("an unset or empty LIVEKIT_URL, key or secret skips with one line and reads no file", () => {
  for (const key of ["LIVEKIT_URL", "LIVEKIT_API_KEY", "LIVEKIT_API_SECRET"] as const) {
    for (const value of [undefined, ""]) {
      const plan = planLivekit({ ...BASE, [key]: value }, "/fixture/.homeagent", noFile);
      expect(plan).toEqual({ kind: "skip", line: "livekit not started: LIVEKIT_URL, LIVEKIT_API_KEY and LIVEKIT_API_SECRET must be set" });
    }
  }
});

test("a secret under 32 characters skips, and the line holds neither the secret nor its length", () => {
  const short = "0123456789abcdef0123456789"; // 27 characters
  const plan = planLivekit({ ...BASE, LIVEKIT_API_SECRET: short }, "/fixture/.homeagent", noFile);
  expect(plan).toEqual({ kind: "skip", line: "livekit not started: LIVEKIT_API_SECRET must be at least 32 characters" });
  expect(plan.kind === "skip" && plan.line.includes(short)).toBe(false);
  expect(plan.kind === "skip" && plan.line.includes("27")).toBe(false);
});

test("a missing binary names its path and starts nothing, with LIVEKIT_SERVER_BIN and the default both checked", () => {
  const named = planLivekit({ ...BASE, LIVEKIT_SERVER_BIN: "/fixture/other/livekit-server" }, "/fixture/.homeagent", () => false);
  expect(named).toEqual({ kind: "skip", line: "livekit not started: no livekit-server at /fixture/other/livekit-server" });
  const fallback = planLivekit(BASE, "/fixture/.homeagent", () => false);
  expect(fallback).toEqual({ kind: "skip", line: "livekit not started: no livekit-server at /fixture/.homeagent/bin/livekit-server" });
});

test("a runnable plan holds the argument array, an environment of PATH, HOME and LIVEKIT_KEYS only, and the ports of the URL", () => {
  const plan = planLivekit(BASE, "/fixture/.homeagent", () => true);
  expect(plan).toEqual({
    kind: "run",
    configPath: "/fixture/.homeagent/livekit.yaml",
    config: "port: 17880\nbind_addresses:\n  - 0.0.0.0\nrtc:\n  tcp_port: 17881\n  port_range_start: 17882\n  port_range_end: 17899\n  use_external_ip: false\n",
    argv: ["/fixture/.homeagent/bin/livekit-server", "--config", "/fixture/.homeagent/livekit.yaml"],
    env: { PATH: "/fixture/bin", HOME: "/fixture/home", LIVEKIT_KEYS: JSON.stringify({ devkey2: SECRET }) },
  });
});

test("a URL without a port gets 7880 and its derived ports; the YAML and every skip line hold neither the secret nor the key", () => {
  const plan = planLivekit({ ...BASE, LIVEKIT_URL: "wss://voice.lan" }, "/fixture/.homeagent", () => true);
  expect(plan.kind).toBe("run");
  if (plan.kind !== "run") return;
  expect(plan.config).toContain("port: 7880\n");
  expect(plan.config).toContain("tcp_port: 7881\n");
  expect(plan.config).toContain("port_range_start: 7882\n");
  expect(plan.config).toContain("port_range_end: 7899\n");
  expect(plan.config).not.toContain(SECRET);
  expect(plan.config).not.toContain("devkey2");
  expect(plan.config).not.toContain("keys:");
  expect(plan.config).not.toContain("node_ip");
  const skip = planLivekit({ ...BASE, LIVEKIT_API_SECRET: "short" }, "/fixture/.homeagent", noFile);
  expect(skip.kind === "skip" && (skip.line.includes(SECRET) || skip.line.includes("devkey2"))).toBe(false);
});

test("LIVEKIT_KEYS, read back with a YAML parser, gives { [key]: secret } for YAML-hostile secrets", () => {
  const secrets = [
    "0123456789abcdef0123456789abcdef #", // a comment marker after a space
    "0123456789abcdef0123456789abcd: ef", // a mapping separator inside the value
    "@0123456789abcdef0123456789abcdef", // a YAML reserved indicator first
    "1234567890123456789012345678901234", // digits only: a number to a YAML reader
  ];
  for (const secret of secrets) {
    const plan = planLivekit({ ...BASE, LIVEKIT_API_SECRET: secret }, "/fixture/.homeagent", () => true);
    expect(plan.kind).toBe("run");
    if (plan.kind !== "run") return;
    expect(Bun.YAML.parse(plan.env.LIVEKIT_KEYS)).toEqual({ devkey2: secret });
  }
});

test("the exit rule: only a forwarded stop exits 0; an unasked end maps to 1, its code, or 128 plus the signal", () => {
  expect(livekitExitCode(true, { exitCode: 0, signalCode: null })).toBe(0); // launchd asked for the stop
  expect(livekitExitCode(false, { exitCode: 0, signalCode: null })).toBe(1); // the server left on its own
  expect(livekitExitCode(false, { exitCode: 3, signalCode: null })).toBe(3);
  expect(livekitExitCode(false, { exitCode: null, signalCode: "SIGKILL" })).toBe(137);
  expect(livekitExitCode(true, { exitCode: null, signalCode: "SIGKILL" })).toBe(0); // killed while stopping
});

test("lanIpv4Addresses drops loopback and IPv6 entries, keeps a LAN and a tunnel address, de-duplicates and sorts (d-lkaddr-1)", () => {
  const interfaces = {
    lo0: [
      { address: "127.0.0.1", family: "IPv4", internal: true },
      { address: "::1", family: "IPv6", internal: true },
    ],
    en0: [
      { address: "fe80::1a:2b:3c:4d", family: "IPv6", internal: false },
      { address: "10.0.0.5", family: "IPv4", internal: false },
    ],
    utun4: [
      { address: "100.64.0.7", family: "IPv4", internal: false }, // a Tailscale tunnel address stays in
      { address: "10.0.0.5", family: "IPv4", internal: false }, // the same address on a second interface
    ],
  };
  expect(lanIpv4Addresses(interfaces)).toEqual(["10.0.0.5", "100.64.0.7"]);
});

test("the join of the address set is the guard's change rule: order and duplicates leave it, an added, removed or replaced address moves it (d-lkaddr-1)", () => {
  const lan = { address: "10.0.0.5", family: "IPv4", internal: false };
  const tunnel = { address: "100.64.0.7", family: "IPv4", internal: false };
  const other = { address: "10.0.0.9", family: "IPv4", internal: false };
  const same = lanIpv4Addresses({ en0: [lan, tunnel] }).join(",");
  expect(lanIpv4Addresses({ utun4: [tunnel], en0: [lan, lan] }).join(",")).toBe(same);
  expect(lanIpv4Addresses({ en0: [lan, tunnel, other] }).join(",")).not.toBe(same); // one added
  expect(lanIpv4Addresses({ utun4: [tunnel] }).join(",")).not.toBe(same); // one removed
  expect(lanIpv4Addresses({}).join(",")).not.toBe(same); // removed down to none
  expect(lanIpv4Addresses({ en0: [other, tunnel] }).join(",")).not.toBe(same); // one replaced
});

test("the real `networkInterfaces()` default holds no loopback address and only dotted quads (T13)", () => {
  // The pattern matches a dotted quad only — no hex letters and no ":" — so an IPv6 address never matches.
  const dottedQuad = /^\d{1,3}(\.\d{1,3}){3}$/;
  const addresses = lanIpv4Addresses(networkInterfaces());
  expect(addresses.includes("127.0.0.1")).toBe(false);
  for (const address of addresses) expect(address).toMatch(dottedQuad);
});
