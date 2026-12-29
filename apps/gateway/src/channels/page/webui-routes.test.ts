// Proves chat serving and HTTP approvals share the gateway's token/origin boundary without a voice Turn.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readDoorToken } from "../../cli/device";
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

function serve(root: string, onApproval?: GatewayOptions["onApproval"], webuiDist = join(root, "chat"), webAuth?: GatewayOptions["webAuth"]) {
  const gateway = startGateway({
    port: 0, webuiDist, onApproval, webAuth,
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

test("the web and voice pages carry the same token and the web page serves only its confined assets", async () => {
  const base = serve(fixture());
  const voicePage = await fetch(`${base}/voice/`);
  expect(voicePage.status).toBe(200);
  expect(voicePage.headers.get("cache-control")).toBe("no-store");
  const voice = await voicePage.text();
  expect(voice).toMatch(/const TOKEN = "[0-9a-f-]{36}"/);
  const response = await fetch(`${base}/webui/`);
  expect(response.status).toBe(200);
  const chat = await response.text();
  expect(chat).toStartWith("chat");
  expect(tokenInPage(chat)).toBe(tokenInPage(voice));
  expect(chat).not.toContain("__TOKEN__");
  expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("access-control-allow-origin")).toBeNull();
  const asset = await fetch(`${base}/webui/assets/app.js`);
  expect(asset.status).toBe(200);
  expect(asset.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
  expect(await asset.text()).toContain("chat");
  const legacy = ["/assets/app.js", "/favicon.ico", "/site.webmanifest"];
  for (const path of ["/webui/assets/..%2Findex.html", "/webui/assets/missing.js", "/webui/index.html", "/webui/other", ...legacy]) {
    expect((await fetch(base + path)).status).toBe(404);
  }
  expect((await fetch(`${base}/webui/`, { method: "POST" })).status).toBe(404);
});

test.each([true, false])("redirects, login and CLI token fallback (built=%s)", async (built) => {
  const root = fixture();
  let password: string | undefined;
  const landing = built ? "/webui/" : "/voice/";
  const base = serve(root, undefined, join(root, built ? "chat" : "missing"), {
    bind: () => "loopback", allowedHosts: () => [], publicUrl: () => "", password: () => password,
  });
  const token = tokenInPage(await (await fetch(`${base}${landing}`)).text());
  expect(token).toMatch(/^[0-9a-f-]{36}$/);
  expect(await readDoorToken((input, init) => fetch(new URL(new URL(input).pathname, base), init), root)).toBe(token);

  for (const configuredPassword of [undefined, "fixture-password"]) {
    password = configuredPassword;
    const query = "?q=a%20b&q=c%2Fd";
    for (const [from, to] of [
      ["/", landing], ["/webui", "/webui/"], ["/voice", "/voice/"],
      ["/chat", "/webui/"], ["/chat/", "/webui/"], ["/chat/assets/app.js", "/webui/assets/app.js"],
    ]) {
      const url = `${base}${from}${query}#/thread%3Aid%3A1`;
      for (const method of ["GET", "HEAD"]) {
        const response = await fetch(url, { method, redirect: "manual" });
        expect(response.status).toBe(302);
        expect(response.headers.get("location")).toBe(to + query);
        expect(response.headers.get("cache-control")).toBe("no-store");
      }
      const denied = await fetch(url, { redirect: "manual", headers: { host: "evil.example" } });
      expect(denied.status).toBe(403);
      expect(denied.headers.get("location")).toBeNull();
    }
    const voice = await fetch(`${base}/voice/`);
    expect(voice.status).toBe(password === undefined ? 200 : 401);
    expect(tokenInPage(await voice.text())).toBe(password === undefined ? token : undefined);
    const webui = await fetch(`${base}/webui/`);
    expect(webui.status).toBe(built ? (password === undefined ? 200 : 401) : 404);
    const html = await webui.text();
    expect(tokenInPage(html)).toBe(built && password === undefined ? token : undefined);
    if (!built) expect(html).toBe("chat app not built: bun run webui:build");
    const asset = await fetch(`${base}/chat/assets/app.js`);
    expect(asset.status).toBe(built ? 200 : 404);
  }
});

// Untrusted or malformed answers cannot reach the answer callback; valid outcomes share the WS mapping.
test("HTTP approval validates token, origin and body before answering", async () => {
  const calls: unknown[][] = [];
  const base = serve(fixture(), async (...args) => {
    calls.push(args);
    return calls.length === 1 ? "approved" : { rejected: "expired" };
  });
  const token = tokenInPage(await (await fetch(`${base}/webui/`)).text());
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
    const token = tokenInPage(await (await fetch(`${base}/webui/`)).text());
    const response = await fetch(`${base}/api/conversations/approval?token=${token}`, {
      method: "POST", body: JSON.stringify({ id: "r1", decision: "deny", revision: 3, digest: "d1" }),
    });
    expect(response.status).toBe(onApproval === undefined ? 503 : 200);
    if (onApproval !== undefined) expect(await response.json()).toEqual({ result: "stale" });
  }
});
