// Purpose: the six browser_* tools (k-browsertools-1) are deferred, refuse and spawn nothing while the browser is off,
// drive navigate -> snapshot -> act -> screenshot -> logs -> close over a real loopback page and the real fake helper
// subprocess, fail cleanly with no open session, block a refused redirect, and reopen a fresh session after close.
// No model and no external network.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, ToolExecutionApi, ToolExecutionResult, ToolPark } from "@earendil-works/pi-durable";
import type { AppConfig } from "../config/schema";
import { BROWSER_DISABLED, BROWSER_TOOL_NAMES, createBrowserToolHost, createBrowserTools, formatNodes, type BrowserToolHost } from "./browser-tools";

// Fake secrets are built by concatenation so the public check never sees a key shape in the source.
const FAKE_KEY = "sk-" + "fixtureFAKEkey000111222";
const ENV_SECRET = "envsecret" + "-value-xyz-0987";
const HELPER = [process.execPath, join(import.meta.dir, "..", "browser", "fake-browser-helper.ts")];

type AnyTool = {
  name: string;
  deferred?: boolean;
  replay?: string;
  execute(args: Record<string, unknown>, api: ToolExecutionApi, toolContext: typeof BACKGROUND_CONTEXT): Promise<ToolExecutionResult | ToolPark>;
};
type Result = { isError?: boolean; output?: readonly { type: string; text?: string; data?: string; mimeType?: string }[] };

let server: ReturnType<typeof Bun.serve>;
let base = "";
let runDir = "";

beforeAll(() => {
  runDir = mkdtempSync(join(tmpdir(), "k-browsertools-"));
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      if (new URL(req.url).pathname === "/away") return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } });
      const page = `<html><head><title>Preview</title></head><body>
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

const browserConfig = (over: Partial<AppConfig["browser"]> = {}): AppConfig["browser"] =>
  ({ enabled: true, helperCommand: HELPER, profileName: "tools", allowedOrigins: [], ...over });

function harness(host: BrowserToolHost | undefined) {
  const tools = createBrowserTools(() => host) as unknown as readonly AnyTool[];
  const api = { callId: "call-1", conversationId: 1 as ConversationId } as unknown as ToolExecutionApi;
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<Result> =>
    (await tools.find((tool) => tool.name === name)!.execute(args, api, BACKGROUND_CONTEXT)) as Result;
  const textOf = (result: Result) => (result.output ?? []).filter((item) => item.type === "text").map((item) => item.text).join("\n");
  return { tools, call, textOf };
}

test("all six tools are deferred with the planned replay modes", () => {
  const { tools } = harness(undefined);
  expect(tools.map((tool) => tool.name)).toEqual([...BROWSER_TOOL_NAMES]);
  expect(tools.every((tool) => tool.deferred === true)).toBe(true);
  expect(tools.map((tool) => tool.replay)).toEqual(["unsafe", "safe", "unsafe", "safe", "safe", "safe"]);
});

test("with no host or a disabled browser every tool refuses and no helper is spawned", async () => {
  const none = harness(undefined);
  for (const name of BROWSER_TOOL_NAMES) {
    const result = await none.call(name, name === "browser_navigate" ? { url: `${base}/` } : name === "browser_act" ? { kind: "click", ref: "save" } : {});
    expect(result.isError).toBe(true);
    expect(none.textOf(result)).toBe(BROWSER_DISABLED);
  }
  for (const settings of [browserConfig({ enabled: false, profileName: "off" }), browserConfig({ helperCommand: [], profileName: "nohelper" })]) {
    const host = createBrowserToolHost({ settings: () => settings, runDir, envValues: () => [ENV_SECRET] });
    const { call, textOf } = harness(host);
    const nav = await call("browser_navigate", { url: `${base}/` });
    expect(nav.isError).toBe(true);
    expect(textOf(nav)).toBe(BROWSER_DISABLED);
    expect(host.active()).toBeUndefined();
    expect(existsSync(join(runDir, "browser-profiles", settings.profileName))).toBe(false);
  }
});

test("navigate, snapshot, act, screenshot, logs and close drive the real helper; secrets are scrubbed", async () => {
  const host = createBrowserToolHost({ settings: () => browserConfig(), runDir, envValues: () => [ENV_SECRET], callTimeoutMs: 10_000 });
  const { call, textOf } = harness(host);
  try {
    // Nothing is open before navigate: the observing tools fail cleanly and start nothing.
    for (const name of ["browser_snapshot", "browser_screenshot", "browser_logs"]) {
      const early = await call(name);
      expect(early.isError).toBe(true);
      expect(textOf(early)).toContain("browser_navigate");
    }
    expect((await call("browser_act", { kind: "click", ref: "save" })).isError).toBe(true);
    expect(host.active()).toBeUndefined();

    const nav = await call("browser_navigate", { url: `${base}/` });
    expect(nav.isError).toBeUndefined();
    expect(textOf(nav)).toBe(`Navigated to ${base}/ (title: Preview). Call browser_snapshot to observe page elements.`);
    expect(existsSync(join(runDir, "browser-profiles", "tools", "helper-started"))).toBe(true);

    // An action before a snapshot has no ref to aim at.
    expect((await call("browser_act", { kind: "click", ref: "save" })).isError).toBe(true);
    const snap = await call("browser_snapshot", { limit: 2 });
    expect(textOf(snap)).toBe('[save] button "save" — Save\n[email] input "email"\n[... 1 more elements]');
    await call("browser_snapshot");
    const acted = await call("browser_act", { kind: "fill", ref: "email", value: "hi" });
    expect(textOf(acted)).toBe("Performed fill on email. Call browser_snapshot before the next action.");
    // The refs are spent: the next action needs a fresh snapshot.
    expect((await call("browser_act", { kind: "click", ref: "save" })).isError).toBe(true);

    const shot = await call("browser_screenshot");
    expect(shot.output).toEqual([{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }, { type: "text", text: "Captured PNG screenshot." }]);

    const logs = textOf(await call("browser_logs"));
    expect(logs).toContain("[log] booted");
    expect(logs).not.toContain(FAKE_KEY);
    expect(logs).not.toContain(ENV_SECRET);
    expect(logs).toContain("[secret]");
    expect(textOf(await call("browser_logs", { limit: 1 })).split("\n")).toHaveLength(1);

    expect(textOf(await call("browser_close"))).toBe("Browser session closed.");
    expect(textOf(await call("browser_close"))).toBe("No browser session was open.");
    const after = await call("browser_snapshot");
    expect(after.isError).toBe(true);
    expect(textOf(after)).toContain("browser_navigate");

    // A fresh session starts on the next navigate.
    expect((await call("browser_navigate", { url: `${base}/` })).isError).toBeUndefined();
    expect(host.active()).toBeDefined();
    expect((await call("browser_snapshot")).isError).toBeUndefined();
  } finally {
    await host.close();
  }
});

test("a refused URL or a redirect to a refused address is blocked and leaves no usable page", async () => {
  const host = createBrowserToolHost({ settings: () => browserConfig({ profileName: "redirect" }), runDir, envValues: () => [], callTimeoutMs: 10_000 });
  const { call, textOf } = harness(host);
  try {
    const file = await call("browser_navigate", { url: "file:///etc/passwd" });
    expect(file.isError).toBe(true);
    expect(textOf(file)).toContain("not allowed");
    const away = await call("browser_navigate", { url: `${base}/away` });
    expect(away.isError).toBe(true);
    expect(textOf(away)).toContain("refused address");
    expect((await call("browser_snapshot")).isError).toBe(true);
  } finally {
    await host.close();
  }
});

test("formatNodes clips long text and reports an empty page", () => {
  expect(formatNodes([], 10)).toBe("The page shows no elements with a ref.");
  const line = formatNodes([{ ref: "r", role: "p", name: "n", text: "x".repeat(300) }], 10);
  expect(line.length).toBeLessThan(200);
  expect(line.endsWith("…")).toBe(true);
});
