// Tests for the browser preview guard and session (k-browser-1, section 15.3): profile isolation, the preview origin
// allowlist, snapshot-before-act refs, redirect re-checks and console scrubbing (K12), against a real loopback page
// and a real helper subprocess over stdio JSON-RPC. No model and no external network.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkPreviewUrl, resolveBrowserProfileDir, validateBrowserAction } from "./policy";
import { BrowserSession } from "./session";

// Fake secrets are built by concatenation so the public check never sees a key shape in the source.
const FAKE_KEY = "sk-" + "fixtureFAKEkey000111222";
const ENV_SECRET = "envsecret" + "-value-xyz-0987";
const HELPER = ["bun", join(import.meta.dir, "fake-browser-helper.ts")];

let server: ReturnType<typeof Bun.serve>;
let base = "";
let runDir = "";

beforeAll(() => {
  runDir = mkdtempSync(join(tmpdir(), "k-browser-"));
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/away") return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } });
      if (path === "/hop") return new Response(null, { status: 302, headers: { location: "/" } });
      const page = `<html><head><title>Preview ${ENV_SECRET}</title></head><body>
<button id="save">Save</button><input id="email" value=""><a id="docs" href="/docs">Docs</a>
<script>console.log("booted"); console.log("token ${FAKE_KEY}"); console.log("env ${ENV_SECRET}")</script></body></html>`;
      return new Response(page, { headers: { "content-type": "text/html" } });
    },
  });
  base = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  server.stop(true);
  rmSync(runDir, { recursive: true, force: true });
});

const start = (profileName: string, allowedOrigins: string[] = []) => {
  const started = BrowserSession.start({ runDir, profileName, helperCommand: HELPER, allowedOrigins, secretValues: [ENV_SECRET], callTimeoutMs: 10_000 });
  if (!started.ok) throw new Error(started.reason);
  return started.value;
};

test("the profile folder is created 0o700 inside <runDir>/browser-profiles and bad names or symlinks are refused", () => {
  const dir = resolveBrowserProfileDir(runDir, "preview-1");
  expect(dir.ok).toBe(true);
  if (!dir.ok) return;
  expect(dir.value.endsWith(join("browser-profiles", "preview-1"))).toBe(true);
  expect(statSync(dir.value).mode & 0o777).toBe(0o700);
  expect(statSync(join(runDir, "browser-profiles")).mode & 0o777).toBe(0o700);
  for (const name of ["../escape", "a/b", "..", ".hidden", "Upper", "", "x".repeat(49), "/etc"]) {
    expect(resolveBrowserProfileDir(runDir, name).ok).toBe(false);
  }
  const outside = mkdtempSync(join(tmpdir(), "k-browser-outside-"));
  symlinkSync(outside, join(runDir, "browser-profiles", "linked"));
  expect(resolveBrowserProfileDir(runDir, "linked")).toEqual({ ok: false, reason: expect.stringContaining("symlink") });
  const otherRun = mkdtempSync(join(tmpdir(), "k-browser-run-"));
  symlinkSync(outside, join(otherRun, "browser-profiles"));
  expect(resolveBrowserProfileDir(otherRun, "p").ok).toBe(false);
  expect(existsSync(join(outside, "p"))).toBe(false);
  rmSync(outside, { recursive: true, force: true });
  rmSync(otherRun, { recursive: true, force: true });
});

test("local previews and owner-allowed origins pass; other schemes, metadata and unknown hosts are refused", () => {
  const allowed = ["https://staging.example.test", "not a url", "ftp://files.example.test"];
  for (const url of ["http://localhost:5173/", "http://127.0.0.1:8080/x", "http://[::1]:3000/", "https://staging.example.test/a"]) {
    expect(checkPreviewUrl(url, allowed).ok).toBe(true);
  }
  for (const url of [
    "file:///etc/passwd",
    "chrome://settings",
    "about:blank",
    "javascript:alert(1)",
    "data:text/html,hi",
    "http://169.254.169.254/latest/meta-data/",
    "http://[fd00:ec2::254]/",
    "https://example.com/",
    "https://localhost:5173/",
    "http://staging.example.test/",
    "ftp://files.example.test/",
    "http://user:pw@localhost:5173/",
  ]) {
    expect(checkPreviewUrl(url, allowed).ok).toBe(false);
  }
  expect(checkPreviewUrl("http://169.254.169.254/", ["http://169.254.169.254"]).ok).toBe(false);
});

test("an action needs a ref from the latest snapshot and never raw coordinates", () => {
  const refs = new Set(["save", "email"]);
  expect(validateBrowserAction({ kind: "click", ref: "save" }, refs)).toEqual({ ok: true, value: { kind: "click", ref: "save" } });
  expect(validateBrowserAction({ kind: "fill", ref: "email", value: "a" }, refs).ok).toBe(true);
  expect(validateBrowserAction({ kind: "click", ref: "ghost" }, refs).ok).toBe(false);
  expect(validateBrowserAction({ kind: "click", x: 10, y: 20 }, refs).ok).toBe(false);
  expect(validateBrowserAction({ kind: "click", ref: "save", x: 10 }, refs).ok).toBe(false);
  expect(validateBrowserAction({ kind: "fill", ref: "email" }, refs).ok).toBe(false);
  expect(validateBrowserAction({ kind: "eval", ref: "save" }, refs).ok).toBe(false);
});

test("the helper runs on the isolated profile; snapshot refs drive act; console and titles are scrubbed", async () => {
  const session = start("flow");
  try {
    const marker = join(runDir, "browser-profiles", "flow", "helper-started");
    expect(await session.act({ kind: "click", ref: "save" })).toEqual({ ok: false, reason: expect.stringContaining("navigate") });
    const nav = await session.navigate(`${base}/hop`);
    expect(nav.ok).toBe(true);
    if (nav.ok) {
      expect(nav.value.url).toBe(`${base}/`);
      expect(nav.value.title).toBe("Preview [secret]");
    }
    expect(existsSync(marker)).toBe(true);
    expect(readFileSync(marker, "utf8")).toMatch(/^\d+$/);
    expect((await session.act({ kind: "click", ref: "save" })).ok).toBe(false);
    const snap = await session.snapshot();
    expect(snap.ok).toBe(true);
    if (snap.ok) expect(snap.value.nodes.map((n) => n.ref)).toEqual(["save", "email", "docs"]);
    expect((await session.act({ kind: "click", x: 5, y: 5 })).ok).toBe(false);
    expect((await session.act({ kind: "click", ref: "nope" })).ok).toBe(false);
    expect(await session.act({ kind: "fill", ref: "email", value: "hi" })).toEqual({ ok: true, value: { kind: "fill", ref: "email", value: "hi" } });
    // The refs are spent by an action: the next one needs a fresh snapshot.
    expect((await session.act({ kind: "click", ref: "save" })).ok).toBe(false);
    const shot = await session.screenshot();
    expect(shot).toEqual({ ok: true, value: { mime: "image/png", base64: "iVBORw0KGgo=" } });
    const logs = await session.consoleLogs();
    expect(logs.ok).toBe(true);
    if (logs.ok) {
      const text = logs.value.map((e) => e.text).join("\n");
      expect(text).toContain("booted");
      expect(text).not.toContain(FAKE_KEY);
      expect(text).not.toContain(ENV_SECRET);
      expect(text).toContain("[secret]");
    }
  } finally {
    await session.close();
  }
});

test("a redirect to a refused address is caught after navigate and leaves no usable page", async () => {
  const session = start("redirect", ["https://staging.example.test"]);
  try {
    expect((await session.navigate("file:///etc/passwd")).ok).toBe(false);
    const nav = await session.navigate(`${base}/away`);
    expect(nav).toEqual({ ok: false, reason: expect.stringContaining("refused address") });
    expect((await session.snapshot()).ok).toBe(false);
    expect((await session.consoleLogs()).ok).toBe(false);
    expect((await session.navigate(`${base}/`)).ok).toBe(true);
    expect((await session.snapshot()).ok).toBe(true);
  } finally {
    await session.close();
  }
});
