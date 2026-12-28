// The chat app's built files (k-webuiserve-1, r-webdrop-1): the gateway serves `apps/webui/dist` at `/chat/`, keeps its
// assets inside their directory, and serves the built-in `src/channels/page/page.html` at `/` whether or not the chat
// app is built. These tests hand it a fixture directory so they do not depend on whether `webui:build` has run.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startGateway, type GatewayState, type TurnLike } from "./gateway";
import { readUiAsset, readUiBundle } from "./ui-bundle";

const EMPTY_STATE: GatewayState = {
  voice: "IDLE",
  tasks: [],
  requests: [],
  notifications: [],
  oralApproval: null,
  history: { day: "2026-11-05", timeZone: "UTC", approvals: [], tasks: [] },
  notes: null,
};

const state = async (): Promise<GatewayState> => EMPTY_STATE;

const turn = (): TurnLike => ({ onFrame() {}, onPlaybackAck() {}, onDisconnect() {}, stopReply() {} });

const serve = (webuiDist: string) =>
  startGateway({
    port: 0,
    createTurn: turn,
    state,
    onClientState() {},
    onNotificationAck() {},
    webuiDist,
  });

/** A built chat app: `index.html` with the token slot, one hashed asset, and a file outside `assets/`. */
const fixture = () => {
  const root = mkdtempSync(join(tmpdir(), "ha-ui-"));
  mkdirSync(join(root, "assets"));
  writeFileSync(
    join(root, "index.html"),
    '<!doctype html><div id="root"></div><script>window.__HA_TOKEN__="__TOKEN__"</script>' +
      '<script type="module" src="/chat/assets/app.js"></script>',
  );
  writeFileSync(join(root, "assets", "app.js"), "console.log('ui');\n");
  writeFileSync(join(root, "secret.txt"), "nope");
  return root;
};

test("readUiBundle reads a built index.html and names its assets directory; an unbuilt one is null", () => {
  const root = fixture();
  try {
    const bundle = readUiBundle(root);
    expect(bundle?.indexHtml).toContain('window.__HA_TOKEN__="__TOKEN__"');
    expect(bundle?.assetsDir).toBe(join(root, "assets"));
    expect(readUiBundle(join(root, "not-built"))).toBeNull();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the built chat page is served with the token, and its assets with a content type", async () => {
  const root = fixture();
  const gateway = serve(root);
  try {
    const base = `http://127.0.0.1:${gateway.port}`;
    const page = await fetch(`${base}/chat/`);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toBe("text/html; charset=utf-8");
    const html = await page.text();
    expect(html).toContain('<script>window.__HA_TOKEN__="');
    expect(html).not.toContain("__TOKEN__");
    expect(html).toContain('src="/chat/assets/app.js"');

    const asset = await fetch(`${base}/chat/assets/app.js`);
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(await asset.text()).toBe("console.log('ui');\n");

    // A file that exists but is outside `assets/` is not part of the bundle, and the root has no asset route.
    expect((await fetch(`${base}/chat/secret.txt`)).status).toBe(404);
    expect((await fetch(`${base}/chat/assets/missing.js`)).status).toBe(404);
    expect((await fetch(`${base}/assets/app.js`)).status).toBe(404);
  } finally {
    gateway.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("an asset path cannot leave the assets directory", async () => {
  const root = fixture();
  const gateway = serve(root);
  try {
    const base = `http://127.0.0.1:${gateway.port}`;
    // The client normalises a literal `..`, so the encoded form is what reaches the server.
    expect((await fetch(`${base}/chat/assets/%2e%2e/secret.txt`)).status).toBe(404);
    expect((await fetch(`${base}/chat/assets/%2e%2e%2fsecret.txt`)).status).toBe(404);

    const assets = join(root, "assets");
    expect(readUiAsset(assets, "/assets/app.js")).not.toBeNull();
    expect(readUiAsset(assets, "/assets/../secret.txt")).toBeNull();
    expect(readUiAsset(assets, `/assets/${"../".repeat(6)}etc/passwd`)).toBeNull();
    expect(readUiAsset(assets, "/assets/")).toBeNull();
    expect(readUiAsset(assets, "/assets/missing.js")).toBeNull();
    expect(readUiAsset(assets, "/assets/%zz")).toBeNull();
    expect(readUiAsset(assets, "/assets/x%00y.js")).toBeNull();
  } finally {
    gateway.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("without a built chat app the built-in page.html is still served at /", async () => {
  const root = mkdtempSync(join(tmpdir(), "ha-ui-"));
  const gateway = serve(join(root, "not-built"));
  try {
    const base = `http://127.0.0.1:${gateway.port}`;
    const page = await fetch(`${base}/`, { redirect: "manual" });
    expect(page.status).toBe(200);
    const html = await page.text();
    // page.html finds the token with `const TOKEN = "..."`; the chat app uses window.__HA_TOKEN__.
    expect(html).toMatch(/const TOKEN = "[0-9a-f-]{36}"/);
    expect((await fetch(`${base}/worklet.js`)).headers.get("content-type")).toBe("application/javascript");
    expect((await fetch(`${base}/assets/app.js`)).status).toBe(404);
    expect((await fetch(`${base}/chat/`)).status).toBe(404);
  } finally {
    gateway.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
