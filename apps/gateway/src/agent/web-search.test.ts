// web_search through a fake fetch: auto picks the first engine with a key and falls back on 429/5xx, structured options reach each engine, domains filter results, a missing key is named, answers are scrubbed and capped, and repeats hit the cache (k-webtools-1).
import { expect, test } from "bun:test";
import { createWebSearch } from "./web-search";

type Seen = { url: string; init: RequestInit };
const asFetch = (fn: (url: string, init: RequestInit) => Promise<Response>) => fn as unknown as typeof fetch;
const NOW = () => new Date("2026-11-08T12:00:00Z");
const bodyOf = (call: Seen) => JSON.parse(call.init.body as string);

test("auto with a Tavily key sends one Tavily call with the structured options and lists filtered results", async () => {
  const seen: Seen[] = [];
  const search = createWebSearch({
    keys: () => ({ TAVILY_API_KEY: "tv-key", GEMINI_API_KEY: "g-key" }),
    defaultBlockedDomains: () => ["spam.example"],
    now: NOW,
    fetch: asFetch(async (url, init) => {
      seen.push({ url, init });
      return Response.json({
        answer: "Short answer.",
        results: [
          { title: "Good", url: "https://www.good.example/a", content: "good   text" },
          { title: "Spam", url: "https://ads.spam.example/b", content: "spam" },
          { title: "Other", url: "https://other.example/c", content: "other" },
        ],
      });
    }),
  });
  const answer = await search("prices", { maxResults: 50, allowedDomains: ["good.example", "other.example"], freshness: "week", includeContent: false });
  expect(answer).toBe("Short answer.\nResults:\n1. Good: https://www.good.example/a\ngood text\n2. Other: https://other.example/c\nother");
  expect(seen).toHaveLength(1);
  expect(seen[0]!.url).toBe("https://api.tavily.com/search");
  expect(new Headers(seen[0]!.init.headers).get("authorization")).toBe("Bearer tv-key");
  expect(bodyOf(seen[0]!)).toEqual({
    query: "prices", max_results: 10, include_answer: true, include_raw_content: false,
    include_domains: ["good.example", "other.example"], exclude_domains: ["spam.example"], time_range: "week",
  });
});

test("an allowed domain overrides a default block; auto falls back from a 429 to the next engine with a key", async () => {
  const urls: string[] = [];
  const search = createWebSearch({
    keys: () => ({ BRAVE_API_KEY: "b-key", EXA_API_KEY: "e-key" }),
    defaultBlockedDomains: () => ["news.example"],
    now: NOW,
    fetch: asFetch(async (url, init) => {
      urls.push(url);
      if (url.startsWith("https://api.search.brave.com/")) return new Response("slow down", { status: 429 });
      expect(new Headers(init.headers).get("x-api-key")).toBe("e-key");
      expect(bodyOf({ url, init })).toMatchObject({ query: "q", numResults: 2, includeDomains: ["news.example"], startPublishedDate: "2026-11-07T12:00:00.000Z" });
      return Response.json({ results: [{ title: "N", url: "https://news.example/1", text: "t".repeat(2000) }] });
    }),
  });
  const answer = await search("q", { maxResults: 2, allowedDomains: ["news.example"], freshness: "day" });
  expect(urls[0]).toContain("count=2");
  expect(urls[0]).toContain("freshness=pd");
  expect(urls[1]).toBe("https://api.exa.ai/search");
  expect(answer.startsWith("Results:\n1. N: https://news.example/1\n")).toBe(true);
  expect(answer.length).toBeLessThan(1300);
});

test("a configured engine does not fall back, a 4xx is not retried, and a missing key is named without any value", async () => {
  let calls = 0;
  const failing = asFetch(async () => { calls += 1; return new Response("x", { status: 503 }); });
  expect(await createWebSearch({ engine: () => "brave", keys: () => ({ BRAVE_API_KEY: "b", EXA_API_KEY: "e" }), fetch: failing })("q")).toBe("Web search failed: HTTP 503.");
  expect(calls).toBe(1);
  const forbidden = asFetch(async () => { calls += 1; return new Response("x", { status: 401 }); });
  expect(await createWebSearch({ keys: () => ({ BRAVE_API_KEY: "b", EXA_API_KEY: "e" }), fetch: forbidden })("q")).toBe("Web search failed: HTTP 401.");
  expect(calls).toBe(2);
  expect(await createWebSearch({ engine: () => "exa", keys: () => ({ TAVILY_API_KEY: "t" }), fetch: failing })("q")).toBe("Web search failed: exa needs EXA_API_KEY, which is not set.");
  expect(await createWebSearch({ fetch: failing })("q")).toBe("Web search is not set up: no search key (TAVILY_API_KEY, BRAVE_API_KEY, EXA_API_KEY or GEMINI_API_KEY).");
  expect(calls).toBe(2);
});

test("a thrown fetch in auto tries the next engine; Gemini sources are filtered by domain and the answer is scrubbed", async () => {
  const search = createWebSearch({
    keys: () => ({ EXA_API_KEY: "e", GEMINI_API_KEY: "g" }),
    envValues: () => ["TOPSECRETVALUE9"],
    now: NOW,
    fetch: asFetch(async (url) => {
      if (url === "https://api.exa.ai/search") throw new TypeError("fetch failed");
      return Response.json({
        candidates: [{
          content: { parts: [{ text: "Answer TOPSECRETVALUE9" }] },
          groundingMetadata: { groundingChunks: [
            { web: { uri: "https://vertexaisearch.example/r/1", title: "blocked.example" } },
            { web: { uri: "https://vertexaisearch.example/r/2", title: "kept.example" } },
          ] },
        }],
      });
    }),
  });
  const answer = await search("q", { blockedDomains: ["blocked.example"] });
  expect(answer).not.toContain("TOPSECRETVALUE9");
  expect(answer).toContain("Sources:\nkept.example: https://vertexaisearch.example/r/2");
  expect(answer).not.toContain("blocked.example");
});

test("with the cache on, a repeat within 5 minutes is answered from memory and a later one calls again", async () => {
  let calls = 0;
  let at = Date.parse("2026-11-08T12:00:00Z");
  const search = createWebSearch({
    googleKey: "g",
    cache: true,
    now: () => new Date(at),
    fetch: asFetch(async () => { calls += 1; return Response.json({ candidates: [{ content: { parts: [{ text: `answer ${calls}` }] } }] }); }),
  });
  expect(await search("Weather")).toBe("answer 1");
  expect(await search(" weather ")).toBe("answer 1");
  expect(await search("weather", { maxResults: 3 })).toBe("answer 2");
  at += 5 * 60_000;
  expect(await search("weather")).toBe("answer 3");
  expect(calls).toBe(3);
});
