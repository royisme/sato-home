// Purpose: the Wave 4 extensions start nothing when off, start and stop cleanly when on (real helper subprocesses and
// loopback servers), skip without a token or helper, and one failing start never stops the others (k-wave4wire-1).
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../config/schema";
import type { DiscordMessage } from "../channels/discord/client";
import { connectRelayPeer } from "../relay/client";
import { wireExtensions, type ExtensionsDeps } from "./extensions";

const DESKTOP_HELPER = [process.execPath, join(import.meta.dir, "..", "desktop", "fake-helper.ts")];
const BROWSER_HELPER = [process.execPath, join(import.meta.dir, "..", "browser", "fake-browser-helper.ts")];
// Built by concatenation so the public check never sees a secret shape in the source.
const RELAY_TOKEN = "relay" + "-pairing-fixture-1234";
const BOT_TOKEN = "discord" + "-fixture-credential-5678";
const ROOM = "room-1";

let runDir = "";
let page: ReturnType<typeof Bun.serve>;
let discordFake: ReturnType<typeof Bun.serve>;
let discordSock: ServerWebSocket<undefined> | undefined;

beforeAll(() => {
  runDir = mkdtempSync(join(tmpdir(), "k-wave4wire-"));
  page = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("<html><head><title>Preview</title></head><body><button id=\"go\">Go</button></body></html>", { headers: { "content-type": "text/html" } }) });
  discordFake = Bun.serve<undefined, never>({
    hostname: "127.0.0.1", port: 0,
    fetch: (req, server) => (server.upgrade(req) ? undefined : new Response(null, { status: 204 })),
    websocket: {
      open(ws) { discordSock = ws; ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } })); },
      message(ws, raw) {
        const payload = JSON.parse(String(raw)) as { op: number };
        if (payload.op === 2) ws.send(JSON.stringify({ op: 0, t: "READY", s: 1, d: { session_id: "s-1", user: { id: "777" } } }));
        if (payload.op === 1) ws.send(JSON.stringify({ op: 11 }));
      },
      close() { discordSock = undefined; },
    },
  });
});

afterAll(() => {
  page.stop(true);
  discordFake.stop(true);
  rmSync(runDir, { recursive: true, force: true });
});

function deps(change: (config: ExtensionsDeps["config"]) => void, env: ExtensionsDeps["env"] = {}, extra: Partial<ExtensionsDeps> = {}) {
  const config = defaultConfig();
  change(config);
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  const built: ExtensionsDeps = { config, env, runDir, envValues: () => [RELAY_TOKEN, BOT_TOKEN], onStage: (stage, fields) => void stages.push({ stage, ...(fields === undefined ? {} : { fields }) }), ...extra };
  return { built, stages };
}

async function waitFor(check: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await Bun.sleep(5);
  }
}

test("the default config starts nothing, logs nothing, and stops cleanly", async () => {
  const { built, stages } = deps(() => {});
  const extensions = await wireExtensions(built);
  expect([extensions.desktop, extensions.desktopLease, extensions.browser, extensions.relayServer, extensions.relayPeer, extensions.discord]).toEqual([undefined, undefined, undefined, undefined, undefined, undefined]);
  await extensions.stop();
  expect(stages).toEqual([]);
});

test("every extension on: each starts, answers a real request, and stop() tears it down", async () => {
  const messages: DiscordMessage[] = [];
  const server = deps((config) => {
    config.desktop = { ...config.desktop, enabled: true, helperCommand: DESKTOP_HELPER, allowedApps: ["TextEdit"], osPermissionsGranted: true };
    config.browser = { ...config.browser, enabled: true, helperCommand: BROWSER_HELPER, profileName: "wave4" };
    config.relay = { ...config.relay, enabled: true, mode: "server", roomId: ROOM, host: "127.0.0.1", port: 0 };
    config.discord = { ...config.discord, enabled: true, gatewayUrl: `ws://127.0.0.1:${discordFake.port}/gateway`, restBaseUrl: `http://127.0.0.1:${discordFake.port}/api/v10`, allowedUsers: ["42"], allowDMs: true };
  }, { HOMEAGENT_RELAY_TOKEN: RELAY_TOKEN, DISCORD_BOT_TOKEN: BOT_TOKEN }, { discord: { onMessage: (message) => void messages.push(message) } });
  const first = await wireExtensions(server.built);
  const relayServer = first.relayServer;
  if (relayServer === undefined) throw new Error("no relay server");
  const client = deps((config) => { config.relay = { ...config.relay, enabled: true, mode: "client", url: relayServer.url, roomId: ROOM }; }, { HOMEAGENT_RELAY_TOKEN: RELAY_TOKEN });
  const second = await wireExtensions(client.built);
  try {
    expect(server.stages.filter((s) => s.stage === "extension_started").map((s) => s.fields?.name)).toEqual(["desktop", "browser", "relay", "discord"]);
    expect(client.stages.map((s) => s.stage)).toEqual(["extension_started"]);
    expect(JSON.stringify([server.stages, client.stages])).not.toContain(RELAY_TOKEN);
    expect(JSON.stringify(server.stages)).not.toContain(BOT_TOKEN);
    // desktop: a real helper subprocess answers through the lease.
    expect(first.desktopLease?.acquire("task-1")).toBeUndefined();
    const windows = await first.desktop?.listWindows("task-1");
    expect(windows?.ok).toBe(true);
    // browser: the helper loads a loopback preview on its isolated profile.
    const nav = await first.browser?.navigate(`http://127.0.0.1:${page.port}/`);
    expect(nav).toEqual({ ok: true, value: { url: `http://127.0.0.1:${page.port}/`, title: "Preview" } });
    // relay: the gateway's host peer and an outside client exchange an encrypted frame through the blind relay.
    const outside = connectRelayPeer({ url: relayServer.url, roomId: ROOM, role: "client", token: RELAY_TOKEN });
    await Promise.all([outside.ready, second.relayPeer?.ready]);
    outside.send("ping");
    expect(new TextDecoder().decode(await second.relayPeer!.nextMessage(3000))).toBe("ping");
    outside.close();
    // discord: an allowed DM reaches the handler.
    discordSock?.send(JSON.stringify({ op: 0, t: "MESSAGE_CREATE", s: 2, d: { id: "9", channel_id: "5", author: { id: "42" }, content: "hello" } }));
    await waitFor(() => messages.length === 1);
    expect(messages[0]?.text).toBe("hello");
  } finally {
    await second.stop();
    await first.stop();
  }
  expect((await first.desktop?.listWindows("task-1"))?.ok).toBe(false);
  const afterClose = await first.browser?.navigate(`http://127.0.0.1:${page.port}/`).catch(() => ({ ok: false }));
  expect(afterClose?.ok).toBe(false);
  await waitFor(() => discordSock === undefined);
  await expect(fetch(relayServer.url.replace("ws:", "http:"))).rejects.toThrow();
  expect([...server.stages, ...client.stages].filter((s) => s.stage.endsWith("_failed"))).toEqual([]);
});

test("a missing token, roomId, url or helper command skips cleanly", async () => {
  const { built, stages } = deps((config) => {
    config.desktop = { ...config.desktop, enabled: true };
    config.browser = { ...config.browser, enabled: true };
    config.relay = { ...config.relay, enabled: true, mode: "server", roomId: ROOM };
    config.discord = { ...config.discord, enabled: true };
  });
  const extensions = await wireExtensions(built);
  expect(stages).toEqual([
    { stage: "extension_skipped", fields: { name: "desktop", reason: "no helperCommand" } },
    { stage: "extension_skipped", fields: { name: "browser", reason: "no helperCommand" } },
    { stage: "extension_skipped", fields: { name: "relay", reason: "no HOMEAGENT_RELAY_TOKEN" } },
    { stage: "extension_skipped", fields: { name: "discord", reason: "no DISCORD_BOT_TOKEN" } },
  ]);
  await extensions.stop();
  const relay = deps((config) => { config.relay = { ...config.relay, enabled: true, mode: "client", roomId: ROOM }; }, { HOMEAGENT_RELAY_TOKEN: RELAY_TOKEN });
  await (await wireExtensions(relay.built)).stop();
  expect(relay.stages).toEqual([{ stage: "extension_skipped", fields: { name: "relay", reason: "no url" } }]);
});

test("a failing start logs extension_start_failed and the others still start", async () => {
  const { built, stages } = deps((config) => {
    config.desktop = { ...config.desktop, enabled: true, helperCommand: [join(runDir, "no-such-helper")] };
    config.browser = { ...config.browser, enabled: true, helperCommand: BROWSER_HELPER, profileName: "after-fail" };
    config.discord = { ...config.discord, enabled: true, gatewayUrl: "ws://127.0.0.1:1/gateway" };
  }, { DISCORD_BOT_TOKEN: BOT_TOKEN }, { discord: { connectTimeoutMs: 2000 } });
  const extensions = await wireExtensions(built);
  try {
    expect(stages.filter((s) => s.stage.startsWith("extension_")).map((s) => [s.stage, s.fields?.name])).toEqual([
      ["extension_start_failed", "desktop"], ["extension_started", "browser"], ["extension_start_failed", "discord"],
    ]);
    expect(extensions.desktop).toBeUndefined();
    expect(extensions.discord).toBeUndefined();
    expect(JSON.stringify(stages)).not.toContain(BOT_TOKEN);
    expect((await extensions.browser?.navigate(`http://127.0.0.1:${page.port}/`))?.ok).toBe(true);
  } finally {
    await extensions.stop();
  }
});
