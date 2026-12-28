// `web_search` on one of several engines (k-webtools-1): Tavily, Brave, Exa, or Gemini with Google
// Search grounding. The engine, the grounding model and the default blocked domains are the owner's
// settings, read per call; the keys are read per call too and never printed. `auto` takes the first
// engine with a key and moves on to the next when one is rate limited, failing or unreachable. The
// host filters results by the domains the call names and caps their size; the model reads them and
// chooses what matters. Callers: `agent/web-tools.ts` (re-export) and `wiring/tasks.ts`. A test
// replaces `fetch`, the clock and the keys.

import type { WebSearchEngine } from "../config/schema";
import { CONTROLLER_CHOICES } from "../config/model-lists";
import { scrubSecrets } from "./memory";
import type { Freshness, WebSearchOptions } from "./web-options";

export type { WebSearchOptions } from "./web-options";

/** Grounding needs a Google model; the active controller may be another provider. */
export const SEARCH_MODEL = CONTROLLER_CHOICES[0]!.model;
/** The cap of a grounded answer or a Tavily answer. */
const ANSWER_CAP = 8000;
/** The cap of one result's snippet or content. */
const RESULT_SNIPPET_CAP = 1200;
/** A repeated search within this window is answered from memory. */
const CACHE_MS = 5 * 60_000;
const CACHE_MAX = 100;
/** The engines `auto` tries, in order, and the key each needs. */
const ENGINE_KEYS = { tavily: "TAVILY_API_KEY", brave: "BRAVE_API_KEY", exa: "EXA_API_KEY", gemini: "GEMINI_API_KEY" } as const;
type Engine = keyof typeof ENGINE_KEYS;
/** Days in each freshness window, for Exa's start date. */
const FRESHNESS_DAYS: Record<Freshness, number> = { day: 1, week: 7, month: 31, year: 366 };
/** Brave's own freshness codes. */
const BRAVE_FRESHNESS: Record<Freshness, string> = { day: "pd", week: "pw", month: "pm", year: "py" };

export type WebSearchInput = WebSearchOptions & { query: string };

export type WebDeps = {
  /** The Gemini key, read by the server only, never printed or logged; `keys().GEMINI_API_KEY` wins. */
  googleKey?: string;
  /** The engines' keys, read per call. */
  keys?: () => Partial<Record<(typeof ENGINE_KEYS)[Engine], string>>;
  /** `webSearch.engine`, read per call; undefined is `auto`. */
  engine?: () => WebSearchEngine | undefined;
  /** `webSearch.defaultBlockedDomains`, read per call. */
  defaultBlockedDomains?: () => readonly string[];
  /** The live secret values every answer is scrubbed of. */
  envValues?: () => readonly string[];
  /** Answer a repeated search from a 5-minute memory; off unless asked, so each test call reaches `fetch`. */
  cache?: boolean;
  fetch?: typeof fetch;
  /** The date is the host's fact, not the model's; also the cache's clock. */
  now?: () => Date;
  timeZone?: string;
  /** The grounding model, read per call (`webSearch.model`, k-models-control-1); undefined uses SEARCH_MODEL. */
  model?: () => string | undefined;
};

type Hit = { title: string; url: string; snippet: string };
/** One engine's outcome; `retry` says `auto` may try the next engine. */
type Outcome = { ok: true; text: string } | { ok: false; retry: boolean; text: string };
type Call = { query: string; max: number; allowed: string[]; blocked: string[]; freshness?: Freshness; content: boolean };

/** A domain as the filter compares it: lower case, no scheme, path, `www.` or `*.`. */
const domainOf = (value: string) => value.trim().toLowerCase().replace(/^[a-z]+:\/\//, "").replace(/\/.*$/, "").replace(/^(\*\.|www\.)/, "");
const hostOf = (url: string) => {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
};
const matches = (host: string, domains: string[]) => host !== "" && domains.some((domain) => host === domain || host.endsWith(`.${domain}`));
/** Whether a result passes the call's domains; a Gemini source is judged by its url host or its title (the domain). */
const passes = (call: Call, ...hosts: string[]) =>
  (call.allowed.length === 0 || hosts.some((host) => matches(host, call.allowed))) && !hosts.some((host) => matches(host, call.blocked));
const cap = (text: string, size: number) => (text.length <= size ? text : `${text.slice(0, size - 1)}…`);

function failure(status: number): Outcome {
  return { ok: false, retry: status === 429 || status >= 500, text: `Web search failed: HTTP ${status}.` };
}

function listed(call: Call, hits: Hit[], answer = ""): Outcome {
  const kept = hits.filter((hit) => passes(call, hostOf(hit.url))).slice(0, call.max);
  if (kept.length === 0 && answer === "") return { ok: true, text: `No web results for "${call.query}".` };
  const lines = kept.map((hit, index) => `${index + 1}. ${hit.title || hit.url}: ${hit.url}${hit.snippet === "" ? "" : `\n${cap(hit.snippet.replace(/\s+/g, " ").trim(), RESULT_SNIPPET_CAP)}`}`);
  return { ok: true, text: [...(answer === "" ? [] : [answer.slice(0, ANSWER_CAP)]), ...(lines.length === 0 ? [] : ["Results:", ...lines])].join("\n") };
}

export function createWebSearch(deps: WebDeps): (query: string, options?: WebSearchOptions) => Promise<string> {
  const request = deps.fetch ?? fetch;
  const now = deps.now ?? (() => new Date());
  const cache = new Map<string, { at: number; text: string }>();
  const post = (url: string, headers: Record<string, string>, body: unknown) =>
    request(url, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });

  const engines: Record<Engine, (key: string, call: Call) => Promise<Outcome>> = {
    tavily: async (key, call) => {
      const response = await post("https://api.tavily.com/search", { authorization: `Bearer ${key}` }, {
        query: call.query, max_results: call.max, include_answer: true, include_raw_content: call.content,
        ...(call.allowed.length === 0 ? {} : { include_domains: call.allowed }),
        ...(call.blocked.length === 0 ? {} : { exclude_domains: call.blocked }),
        ...(call.freshness === undefined ? {} : { time_range: call.freshness }),
      });
      if (!response.ok) return failure(response.status);
      const body = (await response.json()) as { answer?: string; results?: { title?: string; url?: string; content?: string; raw_content?: string }[] };
      const hits = (body.results ?? []).flatMap((item) => (item.url === undefined ? [] : [{ title: item.title ?? "", url: item.url, snippet: (call.content ? item.raw_content : undefined) ?? item.content ?? "" }]));
      return listed(call, hits, (body.answer ?? "").trim());
    },
    brave: async (key, call) => {
      const params = new URLSearchParams({ q: call.query, count: String(call.max), ...(call.freshness === undefined ? {} : { freshness: BRAVE_FRESHNESS[call.freshness] }) });
      const response = await request(`https://api.search.brave.com/res/v1/web/search?${params}`, {
        headers: { accept: "application/json", "x-subscription-token": key }, signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) return failure(response.status);
      const body = (await response.json()) as { web?: { results?: { title?: string; url?: string; description?: string; extra_snippets?: string[] }[] } };
      return listed(call, (body.web?.results ?? []).flatMap((item) => (item.url === undefined ? [] : [{
        title: item.title ?? "", url: item.url, snippet: [item.description ?? "", ...(call.content ? item.extra_snippets ?? [] : [])].join(" "),
      }])));
    },
    exa: async (key, call) => {
      const since = call.freshness === undefined ? undefined : new Date(now().getTime() - FRESHNESS_DAYS[call.freshness] * 86_400_000).toISOString();
      const response = await post("https://api.exa.ai/search", { "x-api-key": key }, {
        query: call.query, numResults: call.max, contents: { text: { maxCharacters: call.content ? RESULT_SNIPPET_CAP : 300 } },
        ...(call.allowed.length === 0 ? {} : { includeDomains: call.allowed }),
        ...(call.blocked.length === 0 ? {} : { excludeDomains: call.blocked }),
        ...(since === undefined ? {} : { startPublishedDate: since }),
      });
      if (!response.ok) return failure(response.status);
      const body = (await response.json()) as { results?: { title?: string; url?: string; text?: string }[] };
      return listed(call, (body.results ?? []).flatMap((item) => (item.url === undefined ? [] : [{ title: item.title ?? "", url: item.url, snippet: item.text ?? "" }])));
    },
    gemini: async (key, call) => {
      const zone = deps.timeZone === undefined ? "" : ` Time zone: ${deps.timeZone}.`;
      const prefix = `Today is ${new Intl.DateTimeFormat("en-CA", { timeZone: deps.timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now())}.${zone}`;
      const scope = [
        call.allowed.length === 0 ? "" : ` Use only these sites: ${call.allowed.join(", ")}.`,
        call.blocked.length === 0 ? "" : ` Do not use these sites: ${call.blocked.join(", ")}.`,
        call.freshness === undefined ? "" : ` Only results from the past ${call.freshness}.`,
      ].join("");
      const response = await post(`https://generativelanguage.googleapis.com/v1beta/models/${deps.model?.() ?? SEARCH_MODEL}:generateContent`, { "x-goog-api-key": key }, {
        contents: [{ role: "user", parts: [{ text: `${prefix}${scope} Search the web and answer briefly: ${call.query}` }] }],
        tools: [{ google_search: {} }],
      });
      if (!response.ok) return failure(response.status);
      type Grounded = { candidates?: { content?: { parts?: { text?: string }[] }; groundingMetadata?: { groundingChunks?: { web?: { uri?: string; title?: string } }[] } }[] };
      const candidate = ((await response.json()) as Grounded).candidates?.[0];
      const answer = (candidate?.content?.parts ?? []).map((part) => part.text ?? "").join("").trim();
      if (answer === "") return { ok: true, text: `No web answer for "${call.query}".` };
      const sources = (candidate?.groundingMetadata?.groundingChunks ?? [])
        .flatMap((chunk) => (chunk.web?.uri === undefined || !passes(call, hostOf(chunk.web.uri), domainOf(chunk.web.title ?? "")) ? [] : [`${chunk.web.title ?? chunk.web.uri}: ${chunk.web.uri}`]))
        .slice(0, call.max);
      return { ok: true, text: [answer.slice(0, ANSWER_CAP), ...(sources.length === 0 ? [] : ["Sources:", ...sources])].join("\n") };
    },
  };

  return async (query, options = {}) => {
    const allowed = (options.allowedDomains ?? []).map(domainOf).filter((domain) => domain !== "");
    const blocked = [...new Set([...(options.blockedDomains ?? []), ...(deps.defaultBlockedDomains?.() ?? [])].map(domainOf))]
      .filter((domain) => domain !== "" && !allowed.includes(domain));
    const call: Call = { query, max: Math.min(10, Math.max(1, Math.trunc(options.maxResults ?? 5) || 5)), allowed, blocked, freshness: options.freshness, content: options.includeContent === true };
    const engine = deps.engine?.() ?? "auto";
    const keys = { ...deps.keys?.() };
    const keyOf = (name: Engine) => (name === "gemini" ? keys.GEMINI_API_KEY ?? deps.googleKey : keys[ENGINE_KEYS[name]]) || undefined;
    const order: Engine[] = engine === "auto" ? (Object.keys(ENGINE_KEYS) as Engine[]).filter((name) => keyOf(name) !== undefined) : [engine];
    if (order.length === 0) return "Web search is not set up: no search key (TAVILY_API_KEY, BRAVE_API_KEY, EXA_API_KEY or GEMINI_API_KEY).";
    const cacheKey = JSON.stringify([engine, query.trim().toLowerCase(), call.max, [...allowed].sort(), [...blocked].sort(), call.freshness ?? "", call.content]);
    const hit = deps.cache === true ? cache.get(cacheKey) : undefined;
    if (hit !== undefined && now().getTime() - hit.at < CACHE_MS) return hit.text;
    let text = "";
    for (const name of order) {
      const key = keyOf(name);
      if (key === undefined) return `Web search failed: ${name} needs ${ENGINE_KEYS[name]}, which is not set.`;
      let outcome: Outcome;
      try {
        outcome = await engines[name](key, call);
      } catch {
        outcome = { ok: false, retry: true, text: "Web search failed: no answer in time." };
      }
      text = deps.envValues === undefined ? outcome.text : scrubSecrets(outcome.text, deps.envValues());
      if (outcome.ok) {
        if (deps.cache === true) {
          cache.delete(cacheKey);
          cache.set(cacheKey, { at: now().getTime(), text });
          if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
        }
        return text;
      }
      if (!outcome.retry || engine !== "auto") return text;
    }
    return text;
  };
}
