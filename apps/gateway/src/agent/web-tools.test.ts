// web_search and web_fetch through fakes of fetch and DNS: what each answers, where a long page goes (k-webpage-1), and the guard, slices and overflow store of k-webtools-1.
import { expect, test } from "bun:test";
import type { ToolExecutionApi, ToolExecutionResult } from "@earendil-works/pi-durable";
import { mkdtempSync, readFileSync, rmSync, statSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { api, context, outputText } from "./conversation-fixture";
import { createOverflowStore } from "./overflow-store";
import { createWebFetch, createWebSearch, createWebTools } from "./web-tools";

type AnyTool = {
  execute(args: Record<string, unknown>, api: ToolExecutionApi, toolContext: typeof context): Promise<ToolExecutionResult>;
};
const asFetch = (fn: (url: string, init: RequestInit) => Promise<Response>) => fn as unknown as typeof fetch;
const NOW = () => new Date("2026-11-08T12:00:00Z");
/** A fresh directory under the OS temp directory, so a saved page never leaves it. */
const newDir = () => mkdtempSync(join(tmpdir(), "web-tools-"));
/** Every name resolves to one public address, so no test reaches real DNS (T3). */
const PUBLIC = async () => ["93.184.216.34"];

test("web_search sends one grounded call on the fixed model and answers with text and sources", async () => {
  const seen: { url: string; key: string | null; body: { tools: unknown; contents: { parts: { text: string }[] }[] } }[] = [];
  const search = createWebSearch({
    googleKey: "test-key",
    fetch: asFetch(async (url, init) => {
      seen.push({ url, key: new Headers(init.headers).get("x-goog-api-key"), body: JSON.parse(init.body as string) });
      return Response.json({
        candidates: [
          {
            content: { parts: [{ text: "Costco " }, { text: "opens at 10." }] },
            groundingMetadata: { groundingChunks: [{ web: { uri: "https://costco.example/hours", title: "Hours" } }] },
          },
        ],
      });
    }),
    now: NOW,
    timeZone: "America/Toronto",
  });
  const [tool] = createWebTools(() => search, () => undefined) as unknown as AnyTool[];
  expect(outputText(await tool!.execute({ query: "costco hours" }, api("c1"), context))).toBe(
    "Costco opens at 10.\nSources:\nHours: https://costco.example/hours",
  );
  expect(seen).toHaveLength(1);
  expect(seen[0]!.url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent");
  expect(seen[0]!.key).toBe("test-key");
  expect(seen[0]!.body.tools).toEqual([{ google_search: {} }]);
  const prompt = seen[0]!.body.contents[0].parts[0].text as string;
  expect(prompt).toContain("Today is 2026-11-08. Time zone: America/Toronto.");
  expect(prompt).toContain("costco hours");
});

test("web_search caps the answer at 8000, answers a 500 with a sentence, and a missing host too", async () => {
  let status = 200;
  const search = createWebSearch({
    googleKey: "test-key",
    fetch: asFetch(async () =>
      status === 200 ? Response.json({ candidates: [{ content: { parts: [{ text: "a".repeat(9000) }] } }] }) : new Response("x", { status }),
    ),
    now: NOW,
  });
  expect(await search("q")).toBe("a".repeat(8000));
  status = 500;
  expect(await search("q")).toBe("Web search failed: HTTP 500.");
  const [bare] = createWebTools(() => undefined, () => undefined) as unknown as AnyTool[];
  expect(outputText(await bare!.execute({ query: "x" }, api("c2"), context))).toBe("Web search is not available here.");
});

test("web_fetch keeps a page's lines, follows a redirect, saves a long page and refuses a non-http url", async () => {
  const calls: string[] = [];
  const dir = newDir();
  const page = createWebFetch({ resolve: PUBLIC,
    dir,
    fetch: asFetch(async (url) => {
      calls.push(url);
      if (url === "http://a.example/") return new Response(null, { status: 302, headers: { location: "/b" } });
      if (url === "http://a.example/b")
        return new Response("<html><style>p{}</style><script>x()</script><p>Hello   <b>world</b></p></html>", {
          headers: { "content-type": "text/html" },
        });
      if (url === "http://big.example/") return new Response("z".repeat(50_000), { headers: { "content-type": "text/plain" } });
      return new Response("no", { status: 404 });
    }),
  });
  expect(await page("http://a.example/")).toBe("Hello world");
  expect(calls).toEqual(["http://a.example/", "http://a.example/b"]);
  const marker = "\n\n[Showing lines 1-1 of 1 (15000 of 50000 characters). Full text: ";
  const answer = await page("http://big.example/");
  expect(answer.startsWith("z".repeat(15_000).concat(marker))).toBe(true);
  expect(answer.endsWith("]")).toBe(true);
  const path = answer.slice(15_000 + marker.length, -1);
  expect(path.startsWith(dir)).toBe(true);
  expect(readFileSync(path, "utf8")).toBe("z".repeat(50_000));
  expect(statSync(path).mode & 0o777).toBe(0o600);
  rmSync(dir, { recursive: true });
  expect(await page("file:///etc/passwd")).toBe("Web fetch failed: only http and https urls are allowed.");
  expect(await page("http://gone.example/")).toBe("Web fetch failed: HTTP 404.");
  const [, fetchTool] = createWebTools(() => undefined, () => page) as unknown as AnyTool[];
  expect(outputText(await fetchTool!.execute({ url: "ftp://x" }, api("c3"), context))).toBe(
    "Web fetch failed: only http and https urls are allowed.",
  );
});

test("web_search dates the prompt in the configured zone, not UTC", async () => {
  let prompt = "";
  const search = createWebSearch({
    googleKey: "test-key",
    fetch: asFetch(async (_url, init) => {
      prompt = JSON.parse(init.body as string).contents[0].parts[0].text;
      return Response.json({ candidates: [{ content: { parts: [{ text: "ok" }] } }] });
    }),
    now: () => new Date("2026-11-09T01:00:00Z"),
    timeZone: "America/Toronto",
  });
  await search("q");
  expect(prompt).toContain("Today is 2026-11-08.");
});

test("web_fetch stops reading a streamed body at 2 MB and counts bytes", async () => {
  const MB = 1024 * 1024;
  let pulled = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled += 1;
      controller.enqueue(new Uint8Array(MB).fill(97));
    },
    cancel() {
      cancelled = true;
    },
  });
  const dir = newDir();
  const big = createWebFetch({ resolve: PUBLIC, dir, fetch: asFetch(async () => new Response(stream, { headers: { "content-type": "text/plain" } })) });
  const answer = await big("http://big.example/");
  const tail = "(15000 of 2097152 characters). Only the first 2 MB of the page were read. Full text: ";
  expect(answer.startsWith("a".repeat(15_000).concat("\n\n[Showing lines 1-1 of 1 ", tail))).toBe(true);
  expect(answer.endsWith("]")).toBe(true);
  const path = answer.slice(15_000 + "\n\n[Showing lines 1-1 of 1 ".length + tail.length, -1);
  expect(readFileSync(path, "utf8")).toBe("a".repeat(2 * 1024 * 1024));
  rmSync(dir, { recursive: true });
  expect(cancelled).toBe(true);
  expect(pulled).toBeLessThan(4);

  // 3-byte characters: 1.5 million of them are 4.5 MB; only the first 2 MB of bytes may be decoded.
  const wide = "\u20ac".repeat(1_500_000);
  const dirWide = newDir();
  const multi = createWebFetch({ resolve: PUBLIC, dir: dirWide, fetch: asFetch(async () => new Response(wide, { headers: { "content-type": "text/plain" } })) });
  const out = await multi("http://wide.example/");
  expect(out.startsWith("\u20ac".repeat(15_000))).toBe(true);
  expect(out).toContain("of 699051 characters). Only the first 2 MB of the page were read. Full text: ");
  rmSync(dirWide, { recursive: true });
});

test("a long html page shows its first 300 lines, a failed save says so, and a short cut page says it was cut", async () => {
  const lines = Array.from({ length: 400 }, (_, n) => `line ${String(n + 1).padStart(3, "0")} ${"x".repeat(40)}`);
  const html = lines.map((line) => `<p>${line}</p>`).join("");
  const fetch400 = asFetch(async () => new Response(html, { headers: { "content-type": "text/html" } }));

  const dir = newDir();
  const saved = await createWebFetch({ resolve: PUBLIC, dir, fetch: fetch400 })("http://long.example/");
  const marker = "\n\n[Showing lines 1-300 of 400 (14999 of 19999 characters). Full text: ";
  expect(saved.slice(0, 14_999)).toBe(lines.slice(0, 300).join("\n"));
  const at = saved.indexOf(marker);
  expect(at).toBe(14_999);
  expect(saved.endsWith("]")).toBe(true);
  const path = saved.slice(at + marker.length, -1);
  expect(path.startsWith(dir)).toBe(true);
  expect(readFileSync(path, "utf8")).toBe(lines.join("\n"));
  rmSync(dir, { recursive: true });

  // The directory does not exist: the answer says the whole text could not be saved.
  const holder = newDir();
  const absent = join(holder, "absent");
  const nowhere = createWebFetch({ resolve: PUBLIC, dir: absent, fetch: fetch400 });
  expect(await nowhere("http://long.example/")).toBe(
    `${lines.slice(0, 300).join("\n")}\n\n[Showing lines 1-300 of 400 (14999 of 19999 characters). The full text could not be saved.]`,
  );
  rmSync(holder, { recursive: true });

  // A cut page whose text is short says it was cut, and saves no file.
  const cut = createWebFetch({ resolve: PUBLIC,
    dir: absent,
    fetch: asFetch(async () => new Response(`<p>x</p>${" ".repeat(3 * 1024 * 1024)}`, { headers: { "content-type": "text/html" } })),
  });
  expect(await cut("http://cut.example/")).toBe("x\n\n[Only the first 2 MB of the page were read.]");
});

test("web_fetch built with its own directory default saves under the OS temp directory", async () => {
  const page = createWebFetch({ resolve: PUBLIC,
    fetch: asFetch(async () => new Response("y".repeat(20_000), { headers: { "content-type": "text/plain" } })),
  });
  const answer = await page("http://plain.example/");
  const marker = "\n\n[Showing lines 1-1 of 1 (15000 of 20000 characters). Full text: ";
  expect(answer.startsWith("y".repeat(15_000).concat(marker))).toBe(true);
  const path = answer.slice(15_000 + marker.length, -1);
  expect(path.startsWith(tmpdir())).toBe(true);
  expect(readFileSync(path, "utf8")).toBe("y".repeat(20_000));
  unlinkSync(path);
});

test("web_fetch refuses a private address, a redirect into the LAN and a name that resolves to loopback, and sends its headers", async () => {
  const seen: { url: string; headers: Headers }[] = [];
  const page = createWebFetch({
    resolve: async (host) => (host === "rebind.example" ? ["127.0.0.1"] : ["93.184.216.34"]),
    fetch: asFetch(async (url, init) => {
      seen.push({ url, headers: new Headers(init.headers) });
      if (url === "http://a.example/") return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data?token=s3cret" } });
      return new Response("ok", { headers: { "content-type": "text/plain" } });
    }),
  });
  expect(await page("http://127.0.0.1:8080/admin")).toBe("Web fetch failed: 127.0.0.1 is a local or private address.");
  expect(await page("http://rebind.example/")).toBe("Web fetch failed: rebind.example is a local or private address.");
  const redirected = await page("http://a.example/");
  expect(redirected).toBe("Web fetch failed: 169.254.169.254 is a local or private address.");
  expect(redirected).not.toContain("s3cret");
  expect(seen.map((call) => call.url)).toEqual(["http://a.example/"]);
  expect(seen[0]!.headers.get("user-agent")).toBe("homeAgent/1.0");
  expect(seen[0]!.headers.get("accept")).toBe("text/markdown, text/html;q=0.9, text/plain;q=0.8, */*;q=0.5");
  expect(await page("http://ok.example/")).toBe("ok");
});

test("web_fetch returns a 1-indexed line slice, clamped, and saves a long page in the overflow store under its root", async () => {
  const root = newDir();
  const lines = Array.from({ length: 400 }, (_, n) => `line ${n + 1} ${"x".repeat(60)}`);
  const page = createWebFetch({
    resolve: PUBLIC,
    overflow: createOverflowStore({ root, envValues: () => ["SECRETVALUE123"] }),
    fetch: asFetch(async (url) => new Response(url.endsWith("/short") ? "a\nb\nc" : `${lines.join("\n")}\nSECRETVALUE123`, { headers: { "content-type": "text/plain" } })),
  });
  expect(await page("http://s.example/short", { startLine: 2, maxLines: 1 })).toBe("b\n\n[Showing lines 2-2 of 3 (1 of 5 characters).]");
  expect(await page("http://s.example/short", { startLine: 99 })).toBe("c\n\n[Showing lines 3-3 of 3 (1 of 5 characters).]");
  const slice = await page("http://s.example/long", { startLine: 10, maxLines: 2 });
  expect(slice.startsWith(`${lines[9]}\n${lines[10]}\n\n[Showing lines 10-11 of 401 `)).toBe(true);
  const path = /Full text: (.+)\]$/.exec(slice)![1]!;
  expect(path.startsWith(join(root, ".overflow"))).toBe(true);
  const saved = readFileSync(path, "utf8");
  expect(saved).not.toContain("SECRETVALUE123");
  expect(saved.startsWith(lines.join("\n"))).toBe(true);
  const whole = await page("http://s.example/long");
  expect(whole).toContain("[Showing lines 1-");
  expect(whole.endsWith(`Full text: ${path}]`)).toBe(true);
  rmSync(root, { recursive: true });
});

test("web_search and web_fetch are deferred and pass their structured options through", async () => {
  const calls: unknown[] = [];
  const tools = createWebTools(
    () => async (query, options) => { calls.push({ query, options }); return "s"; },
    () => async (url, options) => { calls.push({ url, options }); return "f"; },
  );
  expect(tools.map((tool) => tool.deferred)).toEqual([true, true]);
  const [search, fetchTool] = tools as unknown as AnyTool[];
  await search!.execute({ query: "q", maxResults: 3, freshness: "week", blockedDomains: ["x.example"] }, api("c4"), context);
  await fetchTool!.execute({ url: "https://a.example/", startLine: 5, maxLines: 10, includeChrome: true }, api("c5"), context);
  expect(calls).toEqual([
    { query: "q", options: { maxResults: 3, freshness: "week", blockedDomains: ["x.example"] } },
    { url: "https://a.example/", options: { startLine: 5, maxLines: 10, includeChrome: true } },
  ]);
});
