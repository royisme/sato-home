// Proves that the gateway's device listener serves only GET /device/link and GET /device/image/<id> behind bearer auth, revocation, and rate limiting.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deviceConfig, TLS_REQUIRED_LINE } from "../../ops/device-config";
import { deviceForToken, listDevices, pairDevice, revokeDevice } from "../../ops/device-registry";
import { startGateway, type GatewayState } from "./gateway";

const EMPTY: GatewayState = {
  voice: "IDLE", tasks: [], requests: [], notifications: [], oralApproval: null,
  history: { day: "2026-11-06", timeZone: "UTC", approvals: [], tasks: [] }, notes: null,
};

const cleanups: (() => void)[] = [];
afterEach(() => { for (const fn of cleanups.splice(0)) fn(); });

function setup(now?: () => number) {
  const home = mkdtempSync(join(tmpdir(), "device-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const gateway = startGateway({
    port: 0, state: async () => EMPTY,
    createTurn: () => ({ onFrame: () => {}, onPlaybackAck: () => {}, onDisconnect: () => {}, stopReply: () => {} }),
    onClientState: () => {}, onNotificationAck: () => {},
    device: { host: "127.0.0.1", port: 0, authenticate: (token) => deviceForToken(home, token), ...(now === undefined ? {} : { now }) },
  });
  cleanups.push(() => gateway.stop());
  const token = () => readFileSync(join(home, "devices", "board.token"), "utf8").trim();
  return { home, gateway, token, base: `http://127.0.0.1:${gateway.devicePort}` };
}

const auth = (token: string) => ({ headers: { authorization: `Bearer ${token}` } });

test("every path but GET /device/link and GET /device/image/<id>, including /device and /voice/token, is 404 on the device port", async () => {
  const t = setup();
  pairDevice(t.home, "board");
  for (const path of ["/", "/healthz", "/api/config", "/ws", "/assets/x.js", "/worklet.js", "/device", "/voice/token", "/device/link/x", "/device/image/x", "/device/image"]) {
    const response = await fetch(t.base + path, auth(t.token()));
    expect(response.status).toBe(404);
  }
  expect((await fetch(t.base + "/device/link", { method: "POST", ...auth(t.token()) })).status).toBe(404);
});

test("auth: a paired token is let in to GET /device/link; a wrong, missing or query token is refused with one 401", async () => {
  const t = setup();
  pairDevice(t.home, "board");
  const ok = await fetch(t.base + "/device/link", auth(t.token()));
  expect(ok.status).toBe(503);
  expect(await ok.text()).toBe("voice room not configured");
  expect((await fetch(t.base + "/device/link", auth("wrong"))).status).toBe(401);
  expect((await fetch(t.base + "/device/link")).status).toBe(401);
  expect((await fetch(`${t.base}/device/link?token=${t.token()}`)).status).toBe(401);
  expect(await (await fetch(t.base + "/device/link", auth("wrong"))).text()).toBe("unauthorized");
});

test("a revoked token is refused at once, without a restart", async () => {
  const t = setup();
  pairDevice(t.home, "board");
  const token = t.token();
  expect((await fetch(t.base + "/device/link", auth(token))).status).toBe(503);
  expect(revokeDevice(t.home, "board")).toBe(true);
  expect((await fetch(t.base + "/device/link", auth(token))).status).toBe(401);
  expect(revokeDevice(t.home, "board")).toBe(false);
});

test("failed auth is rate limited per address on a fake clock", async () => {
  let now = 0;
  const t = setup(() => now);
  pairDevice(t.home, "board");
  for (let i = 0; i < 5; i++) expect((await fetch(t.base + "/device/link", auth("bad"))).status).toBe(401);
  expect((await fetch(t.base + "/device/link", auth("bad"))).status).toBe(429);
  expect((await fetch(t.base + "/device/link", auth(t.token()))).status).toBe(429);
  now += 61_000;
  expect((await fetch(t.base + "/device/link", auth(t.token()))).status).toBe(503);
});

test("the registry keeps only the hash, and the token file is mode 600 and never printed by pair", () => {
  const home = mkdtempSync(join(tmpdir(), "device-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const path = pairDevice(home, "board");
  const token = readFileSync(path, "utf8").trim();
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(readFileSync(join(home, "devices.json"), "utf8")).not.toContain(token);
  expect(listDevices(home)[0]).toMatchObject({ name: "board", sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
  expect(() => pairDevice(home, "board")).toThrow("already paired");
  expect(() => pairDevice(home, "../x")).toThrow();
  const run = Bun.spawnSync(["bun", "--no-env-file", join(import.meta.dir, "../../cli/main.ts"), "device", "pair", "other"], { env: { ...process.env, HOMEAGENT_HOME: home } });
  const other = readFileSync(join(home, "devices", "other.token"), "utf8").trim();
  expect(run.stdout.toString()).not.toContain(other);
  expect(run.stdout.toString()).toContain("other.token");
});

test("deviceConfig: off by default; a LAN host needs the TLS pair; loopback may be plain", () => {
  expect(deviceConfig({})).toEqual({ enabled: false });
  expect(deviceConfig({ HOMEAGENT_DEVICE_HOST: "192.168.1.5" })).toEqual({ enabled: true, error: TLS_REQUIRED_LINE });
  expect(deviceConfig({ HOMEAGENT_DEVICE_HOST: "127.0.0.1" })).toEqual({ enabled: true, host: "127.0.0.1", port: 8788 });
  expect(deviceConfig({ HOMEAGENT_DEVICE_HOST: "192.168.1.5", HOMEAGENT_DEVICE_PORT: "9000", HOMEAGENT_DEVICE_TLS_CERT: "c", HOMEAGENT_DEVICE_TLS_KEY: "k" }, (p) => `pem:${p}`))
    .toEqual({ enabled: true, host: "192.168.1.5", port: 9000, tls: { cert: "pem:c", key: "pem:k" } });
  expect(deviceConfig({ HOMEAGENT_DEVICE_HOST: "x", HOMEAGENT_DEVICE_PORT: "0" })).toMatchObject({ enabled: true, error: expect.any(String) });
  expect(TLS_REQUIRED_LINE).not.toContain("192.168");
});
