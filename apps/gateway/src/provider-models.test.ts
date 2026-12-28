// Proves provider model catalog discovery, caching, merging, capability filtering and price fallback across Google, Magpie and ElevenLabs TTS.
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProviderModels, ELEVENLABS_MODELS_URL, mergeModelInfo, ModelInfo, parsePiModels } from "./config/provider-models";
import { privateRouteTest } from "../test/distribution-fixture";

export const PI_LIST = `provider model context max-out thinking images
google gemini-new-flash 1M 65.5K yes yes
magpie group/text 131.1K 32K no no
magpie codex/vision 384K 64K yes yes
openai other 128K 8K no yes`;
/** A memo of pi's models.json holding only a magpie block with the canned models (k-provall-1: the file's blocks are the list, pi's rows fill fields). */
const MAGPIE_ONLY = { read: () => ({ version: 1, blocks: [{ name: "magpie", models: [{ id: "group/text", api: "openai-completions", baseUrl: "http://127.0.0.1:4000/v1" }, { id: "codex/vision", api: "openai-completions", baseUrl: "http://127.0.0.1:4000/v1" }] }] }) };
const google = (id: string, methods = ["generateContent"]) => ({ name: `models/${id}`, supportedGenerationMethods: methods, inputTokenLimit: 1000, outputTokenLimit: 100 });
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "homeagent-catalog-"));
  const calls: { url: URL; init?: RequestInit }[] = [];
  let time = Date.now();
  let failGoogle = false;
  let failPi = false;
  let piCalls = 0;
  const request: typeof fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    calls.push({ url, init });
    if (failGoogle) throw new Error("secret-test-key");
    if (url.searchParams.has("pageToken")) return Response.json({ models: [google("gemini-new-pro"), google("gemini-new-pro")] });
    return Response.json({ models: [
      google("gemini-new-flash"), google("gemini-embedding", ["embedContent"]), google("gemini-tts"),
      google("gemini-imagen"), google("gemini-aqa"), google("gemini-live-audio"), google("gemini-image"),
    ], nextPageToken: "next" });
  }, { preconnect: fetch.preconnect });
  const deps = { googleKey: "secret-test-key", fetch: request, now: () => time, cacheDir: dir, piFile: MAGPIE_ONLY,
    listPi: async () => { piCalls++; if (failPi) throw new Error("secret-test-key"); return PI_LIST; },
  };
  return { catalog: createProviderModels(deps), deps, calls, dir, piCalls: () => piCalls,
    advance: (ms: number) => { time += ms; }, fail: (provider: "google" | "magpie") => { if (provider === "google") failGoogle = true; else failPi = true; },
    close: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test("Pi table parses contexts and capabilities without inventing tool use or prices", () => {
  const models = parsePiModels(PI_LIST);
  expect(models.map((model) => model.contextTokens)).toEqual([1_000_000, 131_100, 384_000, 128_000]);
  expect(models[0]).toMatchObject({ id: "gemini-new-flash", maxOutputTokens: 65500, vision: true, thinking: true });
  expect(models[0]!.toolUse).toBeUndefined();
  expect(models[0]!.inputPerMTok).toBeUndefined();
  expect(() => parsePiModels("provider model context max-out thinking images\nmagpie bad nonsense 1K no yes")).toThrow();
});

privateRouteTest("capability precedence is Pi registry > provider API, and a magpie model is free", () => {
  const merged = mergeModelInfo({ id: "gemini-new", provider: "google", contextTokens: 1000, maxOutputTokens: 100, vision: true, thinking: true, toolUse: true, inputPerMTok: 9, outputPerMTok: 10 },
    { contextTokens: 500, maxOutputTokens: 50, vision: false, thinking: false, toolUse: false, inputPerMTok: 5, outputPerMTok: 6 });
  expect(ModelInfo.parse(merged)).toEqual({ id: "gemini-new", provider: "google", contextTokens: 1000, maxOutputTokens: 100, vision: true, thinking: true, toolUse: true, inputPerMTok: 9, outputPerMTok: 10, priceSource: "provider" });
  expect(mergeModelInfo({ id: "new", provider: "google" }, { contextTokens: 400, maxOutputTokens: 40 }).contextTokens).toBe(400);
  expect(mergeModelInfo({ id: "new", provider: "google", contextTokens: 1000, maxOutputTokens: 100, inputPerMTok: 9, outputPerMTok: 10 }, { inputPerMTok: 5, outputPerMTok: 6 })).toMatchObject({ inputPerMTok: 9, outputPerMTok: 10, priceSource: "provider" });
  expect(mergeModelInfo({ id: "group/free", provider: "magpie", contextTokens: 1000, maxOutputTokens: 100 })).toMatchObject({ inputPerMTok: 0, outputPerMTok: 0, priceSource: "free" });
});

test("Google pages filter non-text models, deduplicate ids, merge Pi capabilities and never expose the key", async () => {
  const t = setup();
  try {
    expect(await t.catalog.refresh()).toBe(true);
    const googleRows = t.catalog.list("c").filter((model) => model.provider === "google");
    expect(googleRows.map((model) => model.id)).toEqual(["gemini-new-flash", "gemini-new-pro"]);
    expect(googleRows[0]).toMatchObject({ contextTokens: 1_000_000, maxOutputTokens: 65500, vision: true, thinking: true });
    expect(googleRows[1]).toMatchObject({ contextTokens: 1000, maxOutputTokens: 100, vision: false, priceSource: "provider" });
    expect(googleRows[1]!.inputPerMTok).toBeUndefined();
    expect(t.catalog.get("google", "gemini-3.5-flash-lite")).toMatchObject({ inputPerMTok: 0.3, outputPerMTok: 2.5, priceSource: "provider" });
    expect(t.catalog.list("c").every((model) => model.toolUse === undefined)).toBe(true);
    expect(t.calls).toHaveLength(2);
    expect(t.calls[1]!.url.searchParams.get("pageToken")).toBe("next");
    expect(t.calls.every((call) => !call.url.href.includes(t.deps.googleKey))).toBe(true);
    expect(new Headers(t.calls[0]!.init?.headers).get("x-goog-api-key")).toBe(t.deps.googleKey);
    for (const provider of ["google", "pi"]) expect(readFileSync(join(t.dir, `models-${provider}.json`), "utf8")).not.toContain(t.deps.googleKey);
  } finally { t.close(); }
});

privateRouteTest("task and vision use only magpie entries from Pi; vision requires explicit image support and all magpie prices are free", async () => {
  const t = setup();
  try {
    await t.catalog.refresh();
    expect(t.catalog.list("t").map((model) => model.id)).toEqual(["group/text", "codex/vision"]);
    expect(t.catalog.list("vision").map((model) => model.id)).toEqual(["codex/vision"]);
    expect(t.catalog.list("t").every((model) => model.priceSource === "free" && model.inputPerMTok === 0 && model.outputPerMTok === 0)).toBe(true);
    expect(t.calls.every((call) => call.url.hostname === "generativelanguage.googleapis.com")).toBe(true);
  } finally { t.close(); }
});

test("memory and per-provider disk caches last six hours and concurrent refreshes share work", async () => {
  const t = setup();
  try {
    await Promise.all([t.catalog.refresh(), t.catalog.refresh()]);
    expect(t.piCalls()).toBe(1);
    const restarted = createProviderModels(t.deps);
    t.advance(6 * 60 * 60 * 1000 - 1);
    await restarted.refresh();
    expect(t.calls).toHaveLength(2);
    expect(t.piCalls()).toBe(1);
    expect(restarted.source("c")).toBe("cache");
    expect(restarted.list("t")).toEqual(t.catalog.list("t"));
    t.advance(1);
    await restarted.refresh();
    expect(t.calls).toHaveLength(4);
    expect(t.piCalls()).toBe(2);
  } finally { t.close(); }
});

privateRouteTest("failures fall back independently to stale cache, then the code list", async () => {
  const t = setup();
  try {
    await t.catalog.refresh();
    const before = t.catalog.list("c");
    t.advance(6 * 60 * 60 * 1000); t.fail("google");
    expect(await t.catalog.refresh()).toBe(false);
    expect(t.catalog.list("c")).toEqual(before);
    expect(t.catalog.source("c")).toBe("cache");
    expect(t.catalog.source("t")).toBe("live");
    t.fail("magpie");
    // With no list and no cache, magpie's code list fills the fields of a model the file names (k-provall-1).
    const named = { read: () => ({ version: 1, blocks: [{ name: "magpie", models: [{ id: "minimax-cn/MiniMax-M3", api: "openai-completions", baseUrl: "http://127.0.0.1:4000/v1" }] }] }) };
    const empty = createProviderModels({ ...t.deps, cacheDir: join(t.dir, "missing"), piFile: named });
    expect(await empty.refresh()).toBe(false);
    expect(empty.source("c")).toBe("builtin");
    expect(empty.source("vision")).toBe("builtin");
    expect(empty.list("c").map((model) => model.id)).toContain("gemini-3.5-flash-lite");
    expect(empty.list("t").length).toBeGreaterThan(0);
    expect(empty.list("vision").length).toBeGreaterThan(0);
    expect(empty.list("vision").every((model) => model.vision)).toBe(true);
    expect(JSON.stringify(empty.list("c"))).not.toContain(t.deps.googleKey);
  } finally { t.close(); }
});

test("live merge keeps Pi limits ahead of Google and prices only a model the registry knows", async () => {
  const t = setup();
  try {
    const catalog = createProviderModels({ ...t.deps,
      listPi: async () => "provider model context max-out thinking images\ngoogle gemini-3.5-flash 384K 64K yes no\nmagpie group/text 1M 32K no no",
      fetch: Object.assign(async () => Response.json({ models: [google("gemini-3.5-flash"), google("gemini-unpriced")] }), { preconnect: fetch.preconnect }),
    });
    await catalog.refresh();
    expect(catalog.list("c")[0]).toMatchObject({ id: "gemini-3.5-flash", contextTokens: 384000, maxOutputTokens: 64000, vision: false, thinking: true, inputPerMTok: 1.5, outputPerMTok: 9, priceSource: "provider" });
    expect(catalog.list("c")[1]).toMatchObject({ id: "gemini-unpriced", priceSource: "provider" });
    expect(catalog.list("c")[1]!.inputPerMTok).toBeUndefined();
    expect(ModelInfo.safeParse({ ...catalog.list("c")[0], contextTokens: undefined }).success).toBe(false);
  } finally { t.close(); }
});

test("explicitly unsupported controller tool use is filtered; an unknown tool flag stays unknown", async () => {
  const t = setup();
  try {
    await t.catalog.refresh();
    const path = join(t.dir, "models-google.json");
    const file = JSON.parse(readFileSync(path, "utf8")) as { at: number; models: ModelInfo[] };
    file.models[0]!.toolUse = false;
    writeFileSync(path, JSON.stringify(file));
    const catalog = createProviderModels(t.deps);
    expect(catalog.list("c").filter((model) => model.provider === "google").map((model) => model.id)).toEqual(["gemini-new-pro"]);
    expect(catalog.list("c")[0]!.toolUse).toBeUndefined();
  } finally { t.close(); }
});

test("an old model cache keeps every model and drops the prices it stored", async () => {
  const dir = mkdtempSync(join(tmpdir(), "homeagent-old-cache-"));
  try {
    // The rows an old writer saved: two discovered ids with a stored price and old price sources.
    writeFileSync(join(dir, "models-google.json"), JSON.stringify({ at: 0, models: [
      { id: "gemini-old-priced", provider: "google", contextTokens: 1000, maxOutputTokens: 100, vision: false, thinking: false, toolUse: true, inputPerMTok: 1, outputPerMTok: 2, priceSource: "prices.json" },
      { id: "gemini-old-ceiling", provider: "google", contextTokens: 1000, maxOutputTokens: 100, vision: false, thinking: false, toolUse: true, inputPerMTok: 3, outputPerMTok: 4, priceSource: "ceiling" },
    ] }));
    const catalog = createProviderModels({
      googleKey: "old-cache-test", cacheDir: dir,
      piFile: { read: () => ({ version: 1, blocks: [] }) },
      fetch: Object.assign(async () => { throw new Error("discovery unavailable"); }, { preconnect: fetch.preconnect }),
      listPi: async () => { throw new Error("discovery unavailable"); },
    });
    expect(await catalog.refresh()).toBe(false);
    const rows = catalog.list("c").filter((model) => model.id.startsWith("gemini-old-"));
    expect(rows.map((model) => model.id)).toEqual(["gemini-old-priced", "gemini-old-ceiling"]);
    expect(catalog.source("c")).toBe("cache");
    for (const row of rows) {
      expect(row.inputPerMTok).toBeUndefined();
      expect(row.outputPerMTok).toBeUndefined();
      expect(row.priceSource).toBe("provider");
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test("ElevenLabs TTS models are discovered from GET /v1/models, filtered, deduplicated, cached for six hours and never expose the key", async () => {
  const dir = mkdtempSync(join(tmpdir(), "homeagent-tts-catalog-"));
  const calls: { url: string; headers: Headers }[] = [];
  let time = Date.now();
  let failEleven = false;
  let malformedEleven = false;
  const fetchImpl: typeof fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const headers = new Headers(init?.headers);
    calls.push({ url, headers });
    if (url.startsWith("https://generativelanguage.googleapis.com")) {
      return Response.json({ models: [google("gemini-new-flash")] });
    }
    if (url === ELEVENLABS_MODELS_URL) {
      if (failEleven) throw new Error("eleven-secret-tts-key");
      if (malformedEleven) return Response.json({ unexpected: true });
      return Response.json([
        { model_id: "eleven_v4_turbo", name: "Eleven v4 Turbo", can_do_text_to_speech: true },
        { model_id: "eleven_v4_turbo", name: "Eleven v4 Turbo", can_do_text_to_speech: true },
        { model_id: "eleven_flash_v2_5", name: "Eleven Flash v2.5", can_do_text_to_speech: true },
        { model_id: "eleven_english_sts_v2", name: "STS only", can_do_text_to_speech: false },
      ]);
    }
    throw new Error(`unexpected url ${url}`);
  }, { preconnect: fetch.preconnect });
  const deps = {
    googleKey: "google-test-key",
    elevenLabsKey: "eleven-secret-tts-key",
    fetch: fetchImpl,
    listPi: async () => PI_LIST,
    now: () => time,
    cacheDir: dir,
    piFile: MAGPIE_ONLY,
  };
  try {
    const catalog = createProviderModels(deps);
    expect(await catalog.refresh()).toBe(true);
    expect(catalog.ttsSource?.()).toBe("live");
    expect(catalog.listTts?.().filter((item) => item.provider === "elevenlabs")).toEqual([
      { provider: "elevenlabs", id: "eleven_v4_turbo", name: "Eleven v4 Turbo" },
      { provider: "elevenlabs", id: "eleven_flash_v2_5", name: "Eleven Flash v2.5" },
    ]);
    expect(catalog.listTts?.().some((item) => item.provider === "fish" && item.id === "s2.1-pro-free")).toBe(true);
    expect(catalog.listTts?.().some((item) => item.provider === "omnivoice" && item.id === "omnivoice")).toBe(true);

    const elevenCalls = calls.filter((call) => call.url === ELEVENLABS_MODELS_URL);
    expect(elevenCalls).toHaveLength(1);
    expect(elevenCalls[0]!.headers.get("xi-api-key")).toBe("eleven-secret-tts-key");
    const cachedJson = readFileSync(join(dir, "models-elevenlabs.json"), "utf8");
    expect(cachedJson).not.toContain("eleven-secret-tts-key");

    // Reopen within 6 hours: reads disk cache with zero extra network call.
    const restarted = createProviderModels(deps);
    expect(restarted.ttsSource?.()).toBe("cache");
    time += 6 * 60 * 60 * 1000 - 1;
    await restarted.refresh();
    expect(calls.filter((call) => call.url === ELEVENLABS_MODELS_URL)).toHaveLength(1);

    // Past 6 hours: ElevenLabs failure keeps cache and does not break google or magpie.
    time += 1;
    failEleven = true;
    expect(await restarted.refresh()).toBe(false);
    expect(restarted.ttsSource?.()).toBe("cache");
    expect(restarted.source("c")).toBe("live");
    expect(restarted.source("t")).toBe("live");
    expect(restarted.listTts?.().some((item) => item.id === "eleven_v4_turbo")).toBe(true);

    // With no cache and malformed payload (D11), ElevenLabs falls back to builtin without leaking the key.
    failEleven = false;
    malformedEleven = true;
    const empty = createProviderModels({ ...deps, cacheDir: join(dir, "missing") });
    expect(await empty.refresh()).toBe(false);
    expect(empty.ttsSource?.()).toBe("builtin");
    expect(empty.listTts?.().filter((item) => item.provider === "elevenlabs")).toEqual([
      { provider: "elevenlabs", id: "eleven_flash_v2_5" },
    ]);
    expect(JSON.stringify(empty.listTts?.())).not.toContain("eleven-secret-tts-key");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
