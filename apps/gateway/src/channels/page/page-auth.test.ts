// Purpose: verifies startup-locked bind enforcement, peer-IP local classification, Tailscale/LAN bind fallback without password or interface, session-gated remote /healthz, per-peer bounded brute-force rate limiting, and non-journaled preview-disabled Telegram /web magic links (k-proactive-1 rework).
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { readDoorTokenFile } from "../../ops/door-token";
import { createPageAuth, isLocalPeerAddress, isTailscaleIpv4, type WebBindMode } from "./page-auth";
import { startGateway, tokenInPage, type Gateway, type GatewayState } from "./gateway";

const tempDirs: string[] = [];
const gateways: Gateway[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ha-webauth-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const gw of gateways.splice(0)) await gw.stop();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createWebuiFixture(): string {
  const dir = makeTempDir();
  mkdirSync(join(dir, "assets"), { recursive: true });
  writeFileSync(join(dir, "index.html"), '<!doctype html><script>window.__HA_TOKEN__="__TOKEN__";</script><div id="app">chat</div>');
  return dir;
}

const emptyState = async (): Promise<GatewayState> => ({
  voice: "IDLE",
  tasks: [],
  requests: [],
  notifications: [],
  oralApproval: null,
  history: { day: "2026-12-15", timeZone: "UTC", approvals: [], tasks: [] },
  notes: null,
});

const stubTurn = () => ({ onFrame() {}, onPlaybackAck() {}, onDisconnect() {}, stopReply() {} });

function cookiePair(setCookieHeader: string | null): string {
  expect(setCookieHeader).not.toBeNull();
  expect(setCookieHeader!).toContain("HttpOnly");
  expect(setCookieHeader!).toContain("SameSite=Lax");
  return setCookieHeader!.split(";")[0]!;
}

function findNonLoopbackLocalIpv4(): string | undefined {
  for (const addrs of Object.values(networkInterfaces())) {
    if (addrs === undefined) continue;
    for (const info of addrs) {
      if (!info.internal && info.family === "IPv4") return info.address;
    }
  }
  return undefined;
}

test("listener and login check never disagree: starting with lan and switching config to loopback without a restart still withholds the token on Host 127.0.0.1", async () => {
  const webuiDist = createWebuiFixture();
  let currentBind: WebBindMode = "lan";
  let currentPw: string | undefined = "initial-secret-pw";

  const gw = startGateway({
    port: 0,
    webuiDist,
    webAuth: {
      bind: () => currentBind,
      allowedHosts: () => ["100.64.0.9"],
      publicUrl: () => "",
      password: () => currentPw,
    },
    createTurn: stubTurn,
    state: emptyState,
    onClientState() {},
    onNotificationAck() {},
  });
  gateways.push(gw);

  // Runtime config changes to loopback (and even clears password) without a restart while socket remains on 0.0.0.0.
  currentBind = "loopback";
  currentPw = undefined;

  const voiceRes = await fetch(`http://127.0.0.1:${gw.port}/voice/`, {
    headers: { host: `127.0.0.1:${gw.port}` },
  });
  expect(voiceRes.status).toBe(401);
  expect(tokenInPage(await voiceRes.text())).toBeUndefined();

  const chatRes = await fetch(`http://127.0.0.1:${gw.port}/webui/`, {
    headers: { host: `127.0.0.1:${gw.port}` },
  });
  expect(chatRes.status).toBe(401);
  expect(tokenInPage(await chatRes.text())).toBeUndefined();

  const cfgRes = await fetch(`http://127.0.0.1:${gw.port}/api/config`, {
    headers: { host: `127.0.0.1:${gw.port}` },
  });
  expect(cfgRes.status).toBe(403);
});

test("local privileges are decided from serve.requestIP peer address rather than a spoofed loopback Host header", async () => {
  expect(isLocalPeerAddress("127.0.0.1")).toBe(true);
  expect(isLocalPeerAddress("::1")).toBe(true);
  expect(isLocalPeerAddress("::ffff:127.0.0.1")).toBe(true);
  expect(isLocalPeerAddress("192.168.1.50")).toBe(false);
  expect(isLocalPeerAddress(undefined)).toBe(false);

  const home = makeTempDir();
  const posted: string[] = [];
  const gw = startGateway({
    port: 0,
    doorTokenHome: home,
    webAuth: {
      bind: () => "lan",
      allowedHosts: () => ["mac.tailnet.ts.net"],
      publicUrl: () => "",
      password: () => "strong-web-secret",
      peerAddress: (req, serve) => req.headers.get("x-test-peer") ?? serve.requestIP(req)?.address,
    },
    inputDoor: {
      post: async (_from, text) => {
        posted.push(text);
        return { ok: true, text: "applied" };
      },
      flush: async () => {},
    },
    createTurn: stubTurn,
    state: emptyState,
    onClientState() {},
    onNotificationAck() {},
  });
  gateways.push(gw);

  const doorToken = readDoorTokenFile(home)!;
  expect(doorToken).toBeDefined();

  // Remote peer spoofing `Host: 127.0.0.1` cannot use the local CLI door token.
  const spoofedLanCli = await fetch(`http://127.0.0.1:${gw.port}/input?token=${doorToken}`, {
    method: "POST",
    headers: {
      host: `127.0.0.1:${gw.port}`,
      "x-test-peer": "192.168.1.50",
      "content-type": "application/json",
    },
    body: JSON.stringify({ from: "attacker", text: "injected" }),
  });
  expect(spoofedLanCli.status).toBe(403);
  expect(posted).toEqual([]);

  // True local loopback peer (real `serve.requestIP` -> `127.0.0.1`) succeeds with `door.token` on `/input`,
  // while `door.token` still cannot open browser routes such as `/api/config` while login is active.
  const realLocalCli = await fetch(`http://127.0.0.1:${gw.port}/input?token=${doorToken}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ from: "voice-notes", text: "recording ready" }),
  });
  expect(realLocalCli.status).toBe(200);
  expect(posted).toEqual(["recording ready"]);

  const doorOnConfig = await fetch(`http://127.0.0.1:${gw.port}/api/config?token=${doorToken}`, {
    headers: { host: `127.0.0.1:${gw.port}` },
  });
  expect(doorOnConfig.status).toBe(403);

  // DNS rebinding Host and malformed port checks stay enforced.
  const badHost = await fetch(`http://127.0.0.1:${gw.port}/webui/`, { headers: { host: "evil.example.com" } });
  expect(badHost.status).toBe(403);
  const badPort = await fetch(`http://127.0.0.1:${gw.port}/webui/`, { headers: { host: "127.0.0.1:abc" } });
  expect(badPort.status).toBe(403);
});

test("non-loopback bind without HOMEAGENT_WEB_PASSWORD stays on 127.0.0.1 and logs missing_web_password without stopping the gateway", async () => {
  const home = makeTempDir();
  const webuiDist = createWebuiFixture();
  const stages: [string, Record<string, unknown> | undefined][] = [];

  const authUnit = createPageAuth("tok-unit", {
    bind: () => "lan",
    allowedHosts: () => ["mac.tailnet.ts.net"],
    publicUrl: () => "",
    password: () => undefined,
    onStage: (s, f) => stages.push([s, f]),
  });
  expect(authUnit.activeBind()).toBe("loopback");
  expect(authUnit.listenHosts()).toEqual(["127.0.0.1"]);
  expect(stages).toEqual([
    ["web_bind_fallback", { requested: "lan", actual: "loopback", reason: "missing_web_password" }],
  ]);

  const gwStages: [string, Record<string, unknown> | undefined][] = [];
  const gw = startGateway({
    port: 0,
    webuiDist,
    doorTokenHome: home,
    webAuth: {
      bind: () => "lan",
      allowedHosts: () => ["mac.tailnet.ts.net"],
      publicUrl: () => "",
      password: () => undefined,
      onStage: (s, f) => gwStages.push([s, f]),
    },
    createTurn: stubTurn,
    state: emptyState,
    onClientState() {},
    onNotificationAck() {},
  });
  gateways.push(gw);
  expect(gwStages).toEqual([
    ["web_bind_fallback", { requested: "lan", actual: "loopback", reason: "missing_web_password" }],
  ]);

  // Gateway remained alive on 127.0.0.1 for the local web page.
  const localChat = await fetch(`http://127.0.0.1:${gw.port}/webui/`);
  expect(localChat.status).toBe(200);
  expect(tokenInPage(await localChat.text())).toBe(readDoorTokenFile(home));
});

test("tailscale bind listens on both 127.0.0.1 and the Tailscale interface address, and falls back to 127.0.0.1 with a stage log when no Tailscale address is present", async () => {
  expect(isTailscaleIpv4("100.64.0.1")).toBe(true);
  expect(isTailscaleIpv4("100.127.255.254")).toBe(true);
  expect(isTailscaleIpv4("100.128.0.1")).toBe(false);
  expect(isTailscaleIpv4("192.168.1.10")).toBe(false);

  // Case 1: Tailscale address missing at startup -> stays on 127.0.0.1 and logs why.
  const missingStages: [string, Record<string, unknown> | undefined][] = [];
  const gwFallback = startGateway({
    port: 0,
    webAuth: {
      bind: () => "tailscale",
      allowedHosts: () => ["mac.tailnet.ts.net"],
      publicUrl: () => "",
      password: () => "ts-secret",
      tailscaleAddress: () => undefined,
      onStage: (s, f) => missingStages.push([s, f]),
    },
    createTurn: stubTurn,
    state: emptyState,
    onClientState() {},
    onNotificationAck() {},
  });
  gateways.push(gwFallback);
  expect(missingStages).toEqual([
    ["web_bind_fallback", { requested: "tailscale", actual: "loopback", reason: "tailscale_address_not_found" }],
  ]);

  // Case 2: Tailscale address present -> binds both 127.0.0.1 and the second interface IP on the same port.
  const unitAuth = createPageAuth("tok-ts", {
    bind: () => "tailscale",
    allowedHosts: () => ["100.88.10.4"],
    publicUrl: () => "",
    password: () => "ts-secret",
    tailscaleAddress: () => "100.88.10.4",
  });
  expect(unitAuth.activeBind()).toBe("tailscale");
  expect(unitAuth.listenHosts()).toEqual(["127.0.0.1", "100.88.10.4"]);

  const extraIp = findNonLoopbackLocalIpv4();
  if (extraIp !== undefined) {
    const webuiDist = createWebuiFixture();
    const gwDual = startGateway({
      port: 0,
      webuiDist,
      webAuth: {
        bind: () => "tailscale",
        allowedHosts: () => [extraIp],
        publicUrl: () => "",
        password: () => "ts-secret",
        tailscaleAddress: () => extraIp,
      },
      createTurn: stubTurn,
      state: emptyState,
      onClientState() {},
      onNotificationAck() {},
    });
    gateways.push(gwDual);

    const viaLoopback = await fetch(`http://127.0.0.1:${gwDual.port}/webui/`);
    expect(viaLoopback.status).toBe(401);
    const viaExtra = await fetch(`http://${extraIp}:${gwDual.port}/webui/`);
    expect(viaExtra.status).toBe(401);
  }
});

test("/healthz allows local loopback peers without a session and requires a valid session cookie for remote peers", async () => {
  const gw = startGateway({
    port: 0,
    health: async () => ({ probes: [], providers: [] }),
    webAuth: {
      bind: () => "lan",
      allowedHosts: () => ["100.64.0.9"],
      publicUrl: () => "http://100.64.0.9",
      password: () => "health-pw",
      peerAddress: (req, serve) => req.headers.get("x-test-peer") ?? serve.requestIP(req)?.address,
    },
    createTurn: stubTurn,
    state: emptyState,
    onClientState() {},
    onNotificationAck() {},
  });
  gateways.push(gw);

  // Local peer needs no session.
  const localHealth = await fetch(`http://127.0.0.1:${gw.port}/healthz`);
  expect(localHealth.status).toBe(200);

  // Remote peer without session is rejected even when spoofing `Host: 127.0.0.1`.
  const remoteUnauth = await fetch(`http://127.0.0.1:${gw.port}/healthz`, {
    headers: { host: `127.0.0.1:${gw.port}`, "x-test-peer": "192.168.1.77" },
  });
  expect(remoteUnauth.status).toBe(401);

  // Remote peer with valid session cookie reads /healthz, while replaying the single-use magic link gets 403.
  const magic = new URL(gw.issueWebLink()!);
  const loginRes = await fetch(`http://127.0.0.1:${gw.port}${magic.pathname}${magic.search}`, {
    headers: { host: `100.64.0.9:${gw.port}`, "x-test-peer": "100.64.0.5" },
    redirect: "manual",
  });
  expect(loginRes.status).toBe(303);
  expect(loginRes.headers.get("location")).toBe("/webui/");
  const replayMagic = await fetch(`http://127.0.0.1:${gw.port}${magic.pathname}${magic.search}`, {
    headers: { host: `100.64.0.9:${gw.port}`, "x-test-peer": "100.64.0.5" },
    redirect: "manual",
  });
  expect(replayMagic.status).toBe(403);
  expect(await replayMagic.text()).toContain('name="next" value="/webui/"');
  const sessionCookie = cookiePair(loginRes.headers.get("set-cookie"));
  const remoteAuthed = await fetch(`http://127.0.0.1:${gw.port}/healthz`, {
    headers: { host: `100.64.0.9:${gw.port}`, "x-test-peer": "100.64.0.5", cookie: sessionCookie },
  });
  expect(remoteAuthed.status).toBe(200);
});

test("failed password rate-limiting is tracked per peer address in a bounded table so a hostile LAN device cannot lock the owner out", async () => {
  const webuiDist = createWebuiFixture();
  let now = Date.parse("2026-12-15T16:00:00Z");

  const gw = startGateway({
    port: 0,
    webuiDist,
    webAuth: {
      bind: () => "lan",
      allowedHosts: () => ["100.64.0.9"],
      publicUrl: () => "http://100.64.0.9",
      password: () => "correct-horse-battery",
      peerAddress: (req, serve) => req.headers.get("x-test-peer") ?? serve.requestIP(req)?.address,
      now: () => now,
    },
    createTurn: stubTurn,
    state: emptyState,
    onClientState() {},
    onNotificationAck() {},
  });
  gateways.push(gw);

  // Hostile LAN peer `192.168.1.99` exhausts its 5 attempts and gets 429 on the 6th.
  for (let i = 0; i < 5; i++) {
    const wrong = await fetch(`http://127.0.0.1:${gw.port}/auth/login`, {
      method: "POST",
      headers: {
        host: `100.64.0.9:${gw.port}`,
        "x-test-peer": "192.168.1.99",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: "password=wrong-pw&next=/webui/",
      redirect: "manual",
    });
    expect(wrong.status).toBe(401);
  }
  const attackerLocked = await fetch(`http://127.0.0.1:${gw.port}/auth/login`, {
    method: "POST",
    headers: {
      host: `100.64.0.9:${gw.port}`,
      "x-test-peer": "192.168.1.99",
      "content-type": "application/x-www-form-urlencoded",
    },
    body: "password=correct-horse-battery&next=/webui/",
    redirect: "manual",
  });
  expect(attackerLocked.status).toBe(429);

  // Flood 270 distinct peers to exercise bounded table eviction without throwing or locking the owner.
  for (let i = 0; i < 270; i++) {
    await fetch(`http://127.0.0.1:${gw.port}/auth/login`, {
      method: "POST",
      headers: {
        host: `100.64.0.9:${gw.port}`,
        "x-test-peer": `10.0.${Math.floor(i / 250)}.${(i % 250) + 1}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: "password=bad&next=/webui/",
      redirect: "manual",
    });
  }

  // Owner's phone `100.64.0.2` signs in immediately with the right password and single-use magic link + CSRF work.
  const ownerLogin = await fetch(`http://127.0.0.1:${gw.port}/auth/login`, {
    method: "POST",
    headers: {
      host: `100.64.0.9:${gw.port}`,
      "x-test-peer": "100.64.0.2",
      "content-type": "application/x-www-form-urlencoded",
    },
    body: "password=correct-horse-battery&next=/%09/evil.com",
    redirect: "manual",
  });
  expect(ownerLogin.status).toBe(303);
  expect(ownerLogin.headers.get("location")).toBe("/webui/");
  const sessionCookie = cookiePair(ownerLogin.headers.get("set-cookie"));

  const authedChat = await fetch(`http://127.0.0.1:${gw.port}/webui/`, {
    headers: { host: `100.64.0.9:${gw.port}`, cookie: sessionCookie },
  });
  const csrfToken = tokenInPage(await authedChat.text())!;
  expect(csrfToken).toBeDefined();

  // `/api/config` with a session cookie but no CSRF token is refused (403); with matching CSRF token it succeeds (200).
  const configNoCsrf = await fetch(`http://127.0.0.1:${gw.port}/api/config`, {
    headers: { host: `100.64.0.9:${gw.port}`, cookie: sessionCookie },
  });
  expect(configNoCsrf.status).toBe(403);
  const configWithCsrf = await fetch(`http://127.0.0.1:${gw.port}/api/config?token=${csrfToken}`, {
    headers: { host: `100.64.0.9:${gw.port}`, cookie: sessionCookie },
  });
  expect(configWithCsrf.status).toBe(200);

  // CSRF-less logout cannot drop the owner's session.
  const forgedLogout = await fetch(`http://127.0.0.1:${gw.port}/auth/logout`, {
    method: "POST",
    headers: { host: `100.64.0.9:${gw.port}`, cookie: sessionCookie },
    redirect: "manual",
  });
  expect(forgedLogout.status).toBe(403);

  const validLogout = await fetch(`http://127.0.0.1:${gw.port}/auth/logout?token=${csrfToken}`, {
    method: "POST",
    headers: { host: `100.64.0.9:${gw.port}`, cookie: sessionCookie },
    redirect: "manual",
  });
  expect(validLogout.status).toBe(303);

  // Advance clock 11 minutes: previously locked peer can sign in again.
  now += 11 * 60_000;
  const unlocked = await fetch(`http://127.0.0.1:${gw.port}/auth/login`, {
    method: "POST",
    headers: {
      host: `100.64.0.9:${gw.port}`,
      "x-test-peer": "192.168.1.99",
      "content-type": "application/x-www-form-urlencoded",
    },
    body: "password=correct-horse-battery&next=/webui/",
    redirect: "manual",
  });
  expect(unlocked.status).toBe(303);
});
