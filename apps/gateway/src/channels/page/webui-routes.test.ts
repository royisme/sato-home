// Proves chat serving and HTTP approvals share the gateway's token/origin boundary without a voice Turn.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startGateway, tokenInPage, type Gateway, type GatewayOptions, type GatewayState } from "./gateway";

const roots: string[] = [];
const gateways: Gateway[] = [];
const empty: GatewayState = {
  voice: "IDLE", tasks: [], requests: [], notifications: [],
  oralApproval: null, history: { day: "2026-11-05", timeZone: "UTC", approvals: [], tasks: [] }, notes: null,
};

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ha-webui-"));
  roots.push(root);
  const dir = join(root, "chat");
  mkdirSync(join(dir, "assets"), { recursive: true });
  writeFileSync(join(dir, "index.html"), `chat<script>window.__HA_TOKEN__="__TOKEN__"</script>__TOKEN__`);
  writeFileSync(join(dir, "assets/app.js"), "console.log('chat');");
  return root;
}

function serve(root: string, onApproval?: GatewayOptions["onApproval"], webuiDist = join(root, "chat")) {
  const gateway = startGateway({
    port: 0, webuiDist, onApproval,
    createTurn: () => { throw new Error("HTTP must not create a Turn"); },
    state: async () => empty, onClientState() {}, onNotificationAck() {},
  });
  gateways.push(gateway);
  return `http://127.0.0.1:${gateway.port}`;
}

afterEach(async () => {
  await Promise.all(gateways.splice(0).map((gateway) => gateway.stop()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// / is the built-in page.html (never a redirect, r-webdrop-1); chat gets the same token and only its assets.
test("/ serves page.html, and chat serves its own bundle and confined assets with the same token", async () => {
  const base = serve(fixture());
  const root = await fetch(`${base}/`, { redirect: "manual" });
  expect(root.status).toBe(200);
  expect(root.headers.get("cache-control")).toBe("no-store");
  const voice = await root.text();
  expect(voice).toMatch(/const TOKEN = "[0-9a-f-]{36}"/);
  const response = await fetch(`${base}/chat/`);
  const chat = await response.text();
  expect(chat).toStartWith("chat");
  expect(tokenInPage(chat)).toBeTruthy();
  expect(tokenInPage(chat)).toBe(tokenInPage(voice));
  expect(chat).not.toContain("__TOKEN__");
  expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("access-control-allow-origin")).toBeNull();
  const asset = await fetch(`${base}/chat/assets/app.js`);
  expect(asset.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
  expect(await asset.text()).toContain("chat");
  const legacy = ["/assets/app.js", "/favicon.ico", "/site.webmanifest"];
  for (const path of ["/chat/assets/..%2Findex.html", "/chat/assets/missing.js", "/chat/index.html", "/chat/other", ...legacy]) {
    expect((await fetch(base + path)).status).toBe(404);
  }
  expect((await fetch(`${base}/chat/`, { method: "POST" })).status).toBe(404);
});

// An unbuilt app is explicit, /chat redirects only to its slash form, and / still hands out the token.
test("chat redirect and missing bundle", async () => {
  const root = fixture();
  const base = serve(root, undefined, join(root, "missing"));
  const page = await fetch(`${base}/`, { redirect: "manual" });
  expect(page.status).toBe(200);
  expect(tokenInPage(await page.text())).toMatch(/^[0-9a-f-]{36}$/);
  const redirect = await fetch(`${base}/chat`, { redirect: "manual" });
  expect(redirect.status).toBe(308);
  expect(redirect.headers.get("location")).toBe("/chat/");
  const missing = await fetch(`${base}/chat/`);
  expect(missing.status).toBe(404);
  expect(await missing.text()).toBe("chat app not built: bun run webui:build");
});

// Untrusted or malformed answers cannot reach the answer callback; valid outcomes share the WS mapping.
test("HTTP approval validates token, origin and body before answering", async () => {
  const calls: unknown[][] = [];
  const base = serve(fixture(), async (...args) => {
    calls.push(args);
    return calls.length === 1 ? "approved" : { rejected: "expired" };
  });
  const token = tokenInPage(await (await fetch(`${base}/chat/`)).text());
  const path = `${base}/api/conversations/approval`;
  const body = { id: "r1", decision: "allow", revision: 3, digest: "d1" };
  const post = (text: string, headers?: HeadersInit, suffix = `?token=${token}`) =>
    fetch(path + suffix, { method: "POST", body: text, headers });
  expect((await post(JSON.stringify(body), undefined, "")).status).toBe(403);
  expect((await post(JSON.stringify(body), { origin: "https://foreign.example" })).status).toBe(403);
  for (const invalid of ["{", "null", "[]", JSON.stringify({ id: "r1", decision: "allow", revision: 3 }),
    JSON.stringify({ ...body, revision: 1.5 }), JSON.stringify({ ...body, decision: "approve" })]) {
    expect((await post(invalid)).status).toBe(400);
  }
  expect((await post("x".repeat(16 * 1024 + 1))).status).toBe(413);
  expect((await post(JSON.stringify({ ...body, id: "界".repeat(6000) }))).status).toBe(413);
  expect(calls).toHaveLength(0);
  const applied = await post(JSON.stringify(body), { origin: base });
  expect(applied.status).toBe(200);
  expect(await applied.json()).toEqual({ result: "applied" });
  expect(calls).toEqual([["r1", "allow", 3, "d1"]]);
  expect(await (await post(JSON.stringify(body))).json()).toEqual({ result: "expired" });
});

// Missing handlers fail closed and unexpected controller failures never claim success.
test("approval unavailable and thrown answers", async () => {
  const root = fixture();
  for (const onApproval of [undefined, async () => { throw new Error("answer failed"); }]) {
    const base = serve(root, onApproval);
    const token = tokenInPage(await (await fetch(`${base}/chat/`)).text());
    const response = await fetch(`${base}/api/conversations/approval?token=${token}`, {
      method: "POST", body: JSON.stringify({ id: "r1", decision: "deny", revision: 3, digest: "d1" }),
    });
    expect(response.status).toBe(onApproval === undefined ? 503 : 200);
    if (onApproval !== undefined) expect(await response.json()).toEqual({ result: "stale" });
  }
});
