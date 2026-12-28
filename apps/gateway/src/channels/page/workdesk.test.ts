// k-webui-workdesk-1: the read-only workdesk routes search the host's FTS5 index over notes and journal lines with
// scrubbed, capped snippets, survive an empty or malformed query, summarise the owner-only capabilities without a
// token, URL or helper argv, refuse writes with 405, and sit behind the page's token and Origin checks.
// A temp run directory and a real in-memory database with the migrations; no model, no mock.module.
// Caller: `bun test`.

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { openDb } from "../../db/open";
import { ConfigSchema } from "../../config/schema";
import { startGateway, tokenInPage, type GatewayState } from "./gateway";
import { capabilitySummary, handleWorkdeskRequest, type WorkdeskDoor } from "./workdesk";

const SECRET = "env-value-0123456789abcdefgh";
const RELAY_TOKEN = "relay-token-value-should-never-leak";
const BASE = "http://127.0.0.1:3000";
const EMPTY_STATE: GatewayState = {
  voice: "IDLE", tasks: [], requests: [], notifications: [],
  oralApproval: null, history: { day: "2026-12-26", timeZone: "UTC", approvals: [], tasks: [] }, notes: null,
};

const CONFIG = ConfigSchema.parse({
  ptc: { enabled: true },
  desktop: { enabled: true, helperCommand: ["/opt/helper", "--secret-arg"], allowedApps: ["Safari", "Notes"], osPermissionsGranted: false },
  browser: { enabled: false, helperCommand: [], profileName: "preview", allowedOrigins: ["https://example.org"] },
  relay: { enabled: true, mode: "client", url: "wss://relay.private.example/room", roomId: "room-42" },
  discord: { enabled: true, gatewayUrl: "wss://gateway.private.example", allowedUsers: ["1", "2"], allowedGuilds: ["3"], allowDMs: true },
});

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const clean of cleanups.splice(0)) await clean(); });

async function rig() {
  const runDir = mkdtempSync(join(tmpdir(), "ha-workdesk-"));
  const personaDir = join(runDir, "home");
  mkdirSync(join(personaDir, "memory"), { recursive: true });
  writeFileSync(join(personaDir, "memory", "french.md"), `French lesson every tuesday\nkey ${SECRET} for lesson\n${"lesson ".repeat(80)}\n`);
  const db = await openDb(":memory:");
  await SqliteStorage.open(db.database);
  await db.database.run("INSERT INTO ha_events (at, kind, conv, task, payload) VALUES (?, 'owner_said', 'thread:id:1', NULL, ?)",
    Date.now(), JSON.stringify({ text: "remind me about the lesson tomorrow" }));
  cleanups.push(async () => { await db.close(); rmSync(runDir, { recursive: true, force: true }); });
  const door: WorkdeskDoor = {
    runDir, personaDir, database: db.database, envValues: () => [SECRET],
    capabilities: () => capabilitySummary(CONFIG, (key) => key === "HOMEAGENT_RELAY_TOKEN"),
  };
  const get = async (path: string, method = "GET") => {
    const url = new URL(`${BASE}${path}`);
    return handleWorkdeskRequest(new Request(url, { method }), url, door);
  };
  return { door, get };
}

test("search: notes and journal lines both hit, snippets are scrubbed and capped at 240, limit is clamped", async () => {
  const { get } = await rig();
  const response = await get("/api/workdesk/search?q=lesson&limit=99");
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const body = await response.json();
  expect(body.query).toBe("lesson");
  const sources = new Set(body.hits.map((hit: { source: string }) => hit.source));
  expect(sources.has("file")).toBe(true);
  expect(sources.has("line")).toBe(true);
  const line = body.hits.find((hit: { source: string }) => hit.source === "line");
  expect(line).toEqual({ source: "line", path: null, line: null, conv: "thread:id:1", scope: "thread:id:1", snippet: "remind me about the lesson tomorrow" });
  const text = JSON.stringify(body);
  expect(text).not.toContain(SECRET);
  expect(text).toContain("[secret]");
  for (const hit of body.hits) expect(hit.snippet.length).toBeLessThanOrEqual(240);
  const one = await (await get("/api/workdesk/search?q=lesson&limit=1")).json();
  expect(one.hits.length).toBe(1);
});

test("search: an empty query is empty, and a malformed FTS query finds nothing instead of failing", async () => {
  const { get } = await rig();
  expect(await (await get("/api/workdesk/search?q=%20%20")).json()).toEqual({ query: "", hits: [] });
  const odd = await get(`/api/workdesk/search?q=${encodeURIComponent('"lesson AND (OR NEAR(')}`);
  expect(odd.status).toBe(200);
  expect((await odd.json()).query).toBe('"lesson AND (OR NEAR(');
});

test("capabilities: the exact safe summary, with no token, URL or helper argv", async () => {
  const { get } = await rig();
  const response = await get("/api/workdesk/capabilities");
  expect(response.headers.get("cache-control")).toBe("no-store");
  const body = await response.json();
  expect(body).toEqual({
    ptc: { enabled: true },
    desktop: { enabled: true, configured: true, allowedAppCount: 2, osPermissionsGranted: false },
    browser: { enabled: false, configured: false, profileName: "preview", allowedOriginCount: 1 },
    relay: { enabled: true, mode: "client", roomConfigured: true, tokenSet: true },
    discord: { enabled: true, tokenSet: false, allowDMs: true, allowedUserCount: 2, allowedGuildCount: 1, allowedChannelCount: 0 },
  });
  const text = JSON.stringify(body);
  for (const leak of [RELAY_TOKEN, "wss://", "https://", "/opt/helper", "--secret-arg", "room-42", "Safari"]) expect(text).not.toContain(leak);
});

test("writes are 405 and an unknown route is 404", async () => {
  const { get } = await rig();
  for (const method of ["POST", "PUT", "DELETE"]) {
    expect((await get("/api/workdesk/capabilities", method)).status).toBe(405);
    expect((await get("/api/workdesk/search?q=x", method)).status).toBe(405);
  }
  expect((await get("/api/workdesk/other")).status).toBe(404);
});

test("auth parity: no token or a foreign Origin is refused with 403; the page's token reads; a write is 405", async () => {
  const { door } = await rig();
  const gateway = startGateway({
    port: 0, workdesk: door,
    createTurn: () => { throw new Error("HTTP must not create a Turn"); },
    state: async () => EMPTY_STATE, onClientState() {}, onNotificationAck() {},
  });
  try {
    const base = `http://127.0.0.1:${gateway.port}`;
    const token = tokenInPage(await (await fetch(`${base}/`)).text())!;
    for (const route of ["/api/workdesk/capabilities", "/api/workdesk/search?q=lesson"]) {
      expect((await fetch(`${base}${route}`)).status).toBe(403);
      const sep = route.includes("?") ? "&" : "?";
      expect((await fetch(`${base}${route}${sep}token=${token}`, { headers: { origin: "http://evil.example" } })).status).toBe(403);
      expect((await fetch(`${base}${route}${sep}token=${token}`, { method: "POST" })).status).toBe(405);
    }
    const ok = await fetch(`${base}/api/workdesk/capabilities?token=${token}`);
    expect(ok.status).toBe(200);
    expect((await ok.json()).ptc).toEqual({ enabled: true });
  } finally {
    await gateway.stop();
  }
});
