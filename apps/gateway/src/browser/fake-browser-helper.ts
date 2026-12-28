// Test fixture for browser.test.ts (k-browser-1): a stand-in browser helper over stdio JSON-RPC. It marks the profile
// folder it was given, loads pages with fetch (following only loopback redirects, so no test reaches the network),
// lists elements with an id as refs, and reports console.log("...") lines found in the page as console entries.
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const at = process.argv.indexOf("--user-data-dir");
const profile = at >= 0 ? process.argv[at + 1] : undefined;
if (profile) writeFileSync(join(profile, "helper-started"), String(process.pid));

let html = "";
let url = "";
const acted: unknown[] = [];
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

async function load(target: string): Promise<{ url: string; title: string }> {
  let current = target;
  for (let hop = 0; hop < 5; hop++) {
    const res = await fetch(current, { redirect: "manual" });
    const location = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && location) {
      current = new URL(location, current).href;
      // A real browser would follow it; the fixture stops so no test touches a non-loopback host.
      if (!LOOPBACK.has(new URL(current).hostname)) {
        url = current;
        html = "";
        return { url, title: "" };
      }
      continue;
    }
    html = await res.text();
    url = current;
    return { url, title: /<title>([^<]*)<\/title>/.exec(html)?.[1] ?? "" };
  }
  throw new Error("too many redirects");
}

function nodes(): { ref: string; role: string; name: string; text: string }[] {
  return [...html.matchAll(/<(button|input|select|a)\b[^>]*\bid="([^"]+)"[^>]*>([^<]*)/g)].map((m) => ({
    ref: m[2],
    role: m[1] === "a" ? "link" : m[1],
    name: m[2],
    text: m[3],
  }));
}

async function handle(method: string, params: Record<string, unknown>): Promise<unknown> {
  if (method === "navigate") return load(String(params.url));
  if (method === "snapshot") return { url, nodes: nodes() };
  if (method === "act") {
    acted.push(params.action);
    return { url, acted: acted.length };
  }
  if (method === "screenshot") return { base64: "iVBORw0KGgo=" };
  if (method === "console") {
    return { entries: [...html.matchAll(/console\.log\("([^"]*)"\)/g)].map((m) => ({ level: "log", text: m[1] })) };
  }
  if (method === "close") return { closed: true };
  throw new Error(`unknown method ${method}`);
}

const decoder = new TextDecoder();
let buffer = "";
for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk, { stream: true });
  let newline = buffer.indexOf("\n");
  while (newline >= 0) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    newline = buffer.indexOf("\n");
    const msg = JSON.parse(line) as { id: number; method: string; params?: Record<string, unknown> };
    let reply: object;
    try {
      reply = { jsonrpc: "2.0", id: msg.id, result: await handle(msg.method, msg.params ?? {}) };
    } catch (error) {
      reply = { jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: error instanceof Error ? error.message : String(error) } };
    }
    process.stdout.write(`${JSON.stringify(reply)}\n`);
    if (msg.method === "close") process.exit(0);
  }
}
