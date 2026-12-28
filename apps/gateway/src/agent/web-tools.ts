// web_search and web_fetch (s-web-1, k-webpage-1, k-webtools-1): the tools, and the fetch of one page
// through the network guard. The search engines live in `agent/web-search.ts`. Callers: `agent/tools.ts`,
// `wiring/tasks.ts`. A test replaces `fetch`, DNS (`resolve`) and where a long page is saved.
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { arr, bool, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { pageText } from "./page-text";
import type { OverflowStore } from "./overflow-store";
import { guardUrl, type Resolve } from "./web-guard";
import { FRESHNESS, type WebFetchOptions, type WebSearchOptions } from "./web-options";

export { createWebSearch, SEARCH_MODEL, type WebDeps, type WebSearchInput, type WebSearchOptions } from "./web-search";

const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });

// A longer page shows its first lines and saves its whole text to a file (Hermes's web_extract uses 15,000; k-webpage-1).
const PAGE_CAP = 15_000;
const BODY_CAP = 2 * 1024 * 1024;
const MAX_REDIRECTS = 5;
/** What a fetch says it is and what it prefers to read (k-webtools-1). */
const FETCH_HEADERS = { "user-agent": "homeAgent/1.0", accept: "text/markdown, text/html;q=0.9, text/plain;q=0.8, */*;q=0.5" };

export type { WebFetchOptions } from "./web-options";
export type WebFetchInput = WebFetchOptions & { url: string };

/** The body as text, read incrementally: the reader is cancelled once BODY_CAP bytes are in, and `cut` says it was. */
async function readCapped(response: Response): Promise<{ text: string; cut: boolean }> {
  if (response.body === null) return { text: "", cut: false };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (size < BODY_CAP) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
  }
  const cut = size >= BODY_CAP;
  if (cut) await reader.cancel();
  const bytes = new Uint8Array(Math.min(size, BODY_CAP));
  let at = 0;
  for (const chunk of chunks) {
    const part = chunk.subarray(0, bytes.length - at);
    bytes.set(part, at);
    at += part.length;
  }
  return { text: new TextDecoder().decode(bytes), cut };
}

/** How many lines from `from` fit in PAGE_CAP characters, at most `limit`, and at least one. */
function fit(lines: string[], from: number, limit: number): number {
  let size = lines[from]!.length;
  let shown = 1;
  while (shown < limit && from + shown < lines.length && size + 1 + lines[from + shown]!.length <= PAGE_CAP) size += 1 + lines[from + shown++]!.length;
  return shown;
}

/**
 * What web_fetch answers for a page's text: the whole text, or some of its lines and the path of a
 * file that holds it all. With `startLine` or `maxLines` the answer is that 1-indexed slice.
 */
function deliver(text: string, cut: boolean, save: (text: string) => string, options: WebFetchOptions): string {
  const read = cut ? " Only the first 2 MB of the page were read." : "";
  const sliced = options.startLine !== undefined || options.maxLines !== undefined;
  if (!sliced && text.length <= PAGE_CAP) return cut ? `${text}\n\n[${read.trim()}]` : text;
  const lines = text.split("\n");
  const from = Math.min(lines.length, Math.max(1, Math.trunc(options.startLine ?? 1))) - 1;
  const shown = fit(lines, from, sliced ? Math.max(1, Math.trunc(options.maxLines ?? lines.length)) : lines.length);
  const slice = lines.slice(from, from + shown).join("\n");
  const head = slice.length > PAGE_CAP ? slice.slice(0, PAGE_CAP) : slice;
  let where = "";
  if (text.length > PAGE_CAP)
    try {
      where = ` Full text: ${save(text)}`;
    } catch {
      where = " The full text could not be saved.";
    }
  return `${head}\n\n[Showing lines ${from + 1}-${from + shown} of ${lines.length} (${head.length} of ${text.length} characters).${read}${where}]`;
}

/** Saves a page under `dir` with a random name: the default when no overflow store is wired. */
const saveIn = (dir: string) => (text: string) => {
  const path = join(dir, `homeagent-page-${randomBytes(8).toString("hex")}.md`);
  writeFileSync(path, text, { mode: 0o600, flag: "wx" });
  return path;
};

/** One GET of a public http(s) url, as text; the guard checks the url and every redirect. Never throws. */
export function createWebFetch(
  deps: { fetch?: typeof fetch; dir?: string; overflow?: OverflowStore; resolve?: Resolve } = {},
): (url: string, options?: WebFetchOptions) => Promise<string> {
  const request = deps.fetch ?? fetch;
  const overflow = deps.overflow;
  const save = overflow === undefined ? saveIn(deps.dir ?? tmpdir()) : (text: string) => overflow.save(text, "md").path;
  return async (url, options = {}) => {
    try {
      let target = url;
      const signal = AbortSignal.timeout(15_000);
      for (let hops = 0; ; hops++) {
        const guard = await guardUrl(target, { resolve: deps.resolve });
        if (!guard.ok) return `Web fetch failed: ${guard.reason}`;
        const response = await request(guard.url.href, { redirect: "manual", signal, headers: FETCH_HEADERS });
        const location = response.headers.get("location");
        if (response.status >= 300 && response.status < 400 && location !== null) {
          if (hops >= MAX_REDIRECTS) return "Web fetch failed: too many redirects.";
          target = new URL(location, target).href;
          continue;
        }
        if (!response.ok) return `Web fetch failed: HTTP ${response.status}.`;
        const body = await readCapped(response);
        const type = response.headers.get("content-type") ?? "";
        const page = type.includes("html") || /^\s*</.test(body.text)
          ? await pageText(body.text, target, { includeChrome: options.includeChrome, markdown: true })
          : body.text.trim();
        return page === "" ? "Web fetch: the page is empty." : deliver(page, body.cut, save, options);
      }
    } catch {
      return "Web fetch failed: no page in time.";
    }
  };
}

/**
 * The hosts are read at call time, as `host.models` is: a test that builds the tools alone passes none.
 * Both tools are deferred (k-webtools-1): a controller turn loads them through `tool_search`, so
 * they add nothing to the declared prefix until then.
 */
export function createWebTools(
  search: () => ((query: string, options?: WebSearchOptions) => Promise<string>) | undefined,
  fetchPage: () => ((url: string, options?: WebFetchOptions) => Promise<string>) | undefined,
) {
  const webSearch = defineTool({
    name: "web_search",
    description:
      "Search the internet for current facts. Returns a short answer or a numbered list of results (title, url, snippet) with source links; the host adds today's date and time zone. query is a plain question or phrase. maxResults is 1-10 (default 5); allowedDomains keeps only results from those sites; blockedDomains drops results from those sites; freshness limits results to the past day, week, month or year; includeContent asks for longer page content in each result.",
    parameters: obj({
      query: str({ minLength: 1 }),
      maxResults: opt(int({ minimum: 1, maximum: 10 })),
      allowedDomains: opt(arr(str({ minLength: 1 }))),
      blockedDomains: opt(arr(str({ minLength: 1 }))),
      freshness: opt(oneOf(FRESHNESS)),
      includeContent: opt(bool()),
    }),
    replay: "safe",
    deferred: true,
    execute: async ({ query, ...options }) => {
      const host = search();
      if (host === undefined) return text("Web search is not available here.");
      return text(await host(query, options));
    },
  });

  const webFetch = defineTool({
    name: "web_fetch",
    description:
      "Fetch one public http or https page and read it as Markdown text: headings, lists, tables, code blocks, links as [text](url). Local and private addresses are refused. A page longer than 15000 characters shows its first lines and saves its whole text to a file whose path the result gives. url is the full address. startLine (1-indexed) and maxLines return that slice of the page's lines instead. includeChrome keeps navigation, footers and sidebars that are otherwise left out of a page with a main or article part.",
    parameters: obj({
      url: str({ minLength: 1 }),
      startLine: opt(int({ minimum: 1 })),
      maxLines: opt(int({ minimum: 1 })),
      includeChrome: opt(bool()),
    }),
    replay: "safe",
    deferred: true,
    execute: async ({ url, ...options }) => {
      const host = fetchPage();
      if (host === undefined) return text("Web fetch is not available here.");
      return text(await host(url, options));
    },
  });

  return [webSearch, webFetch] as const satisfies readonly ToolRegistration[];
}
