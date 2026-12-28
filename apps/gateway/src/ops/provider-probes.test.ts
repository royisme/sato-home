// Proves provider role selection and probe outcomes, and one provider block's model list (k-provstore-1), with fake fetches and a fake clock, and that a model id holding the key is left out of that list (k-provtools-1 revision 2).
import { expect, test } from "bun:test";
import type { ProviderView } from "../config/pi-models-store";
import {
  createProviderProbes,
  ELEVENLABS_MODELS_URL,
  FISH_MODELS_URL,
  GEMINI_MODELS_URL,
  probeBlock,
  providerKeys,
} from "./provider-probes";

/** A clock that never fires: the probe's timeout never comes. */
const quietClock = { now: () => 0, setTimer: () => 0, clearTimer: () => {} };

/** A fetch that records its calls and answers with the given status. */
const recorder = (status: number) => {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return new Response("{}", { status });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
};

const threeKeys = {
  stt: { provider: "google", apiKey: "gemini-key" },
  llm: { provider: "google", apiKey: "gemini-key" },
  tts: { provider: "fish", apiKey: "fish-key" },
};

test("every provider has one free GET, and the key stays in the header", async () => {
  const { calls, fetchImpl } = recorder(200);
  const probes = createProviderProbes({ fetch: fetchImpl, keys: threeKeys, clock: quietClock });
  expect(probes.map((probe) => probe.name)).toEqual(["stt", "llm", "tts"]);
  expect(await Promise.all(probes.map((probe) => probe.check()))).toEqual(["ok", "ok", "ok"]);
  expect(calls.map((call) => call.url)).toEqual([GEMINI_MODELS_URL, GEMINI_MODELS_URL, FISH_MODELS_URL]);
  expect(calls.every((call) => call.init?.method === "GET")).toBe(true);
  expect(calls[0]?.init?.headers).toEqual({ "x-goog-api-key": "gemini-key" });
  expect(calls[2]?.init?.headers).toEqual({ Authorization: "Bearer fish-key" });
  // The key is never part of the URL, so it can never reach a log line through one.
  expect(calls.some((call) => call.url.includes("gemini-key") || call.url.includes("fish-key"))).toBe(false);
});

test("a rejected key is a failure", async () => {
  const { fetchImpl } = recorder(401);
  const probes = createProviderProbes({ fetch: fetchImpl, keys: threeKeys, clock: quietClock });
  expect(await probes[0]!.check()).toBe("failed");
});

test("a refused connection is a failure", async () => {
  const fetchImpl = (async () => {
    throw new Error("connection refused");
  }) as unknown as typeof fetch;
  const probes = createProviderProbes({ fetch: fetchImpl, keys: threeKeys, clock: quietClock });
  expect(await probes[2]!.check()).toBe("failed");
});

test("a probe that hangs fails when the clock aborts it", async () => {
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    })) as unknown as typeof fetch;
  let abort: (() => void) | undefined;
  const clock = {
    now: () => 0,
    setTimer: (callback: () => void) => {
      abort = callback;
      return 0;
    },
    clearTimer: () => {},
  };
  const probes = createProviderProbes({ fetch: fetchImpl, keys: threeKeys, clock });
  const check = probes[0]!.check();
  abort?.();
  expect(await check).toBe("failed");
});

test("a provider with no endpoint is unknown and is never called", async () => {
  const { calls, fetchImpl } = recorder(200);
  const probes = createProviderProbes({
    fetch: fetchImpl,
    keys: { stt: { provider: "somebody-else", apiKey: "key" } },
    clock: quietClock,
  });
  expect(await probes[0]!.check()).toBe("unknown");
  expect(calls.length).toBe(0);
});

test("a role without a key fails without a call", async () => {
  const { calls, fetchImpl } = recorder(200);
  const probes = createProviderProbes({ fetch: fetchImpl, keys: { stt: undefined }, clock: quietClock });
  expect(await probes[0]!.check()).toBe("failed");
  expect(calls.length).toBe(0);
});

test("the roles take the env key of their own provider", () => {
  const providers = { stt: { provider: "google" }, llm: { provider: "google" }, tts: { provider: "fish" } };
  expect(providerKeys({ providers, env: { GEMINI_API_KEY: "g", FISH_AUDIO_API_KEY: "f" } })).toEqual({
    stt: { provider: "google", apiKey: "g" },
    llm: { provider: "google", apiKey: "g" },
    tts: { provider: "fish", apiKey: "f" },
  });
  expect(providerKeys({ providers, env: {} })).toEqual({ stt: undefined, llm: undefined, tts: undefined });
});

test("an ElevenLabs STT pick without an ElevenLabs key probes Google", () => {
  const providers = { stt: { provider: "elevenlabs" }, llm: { provider: "google" }, tts: { provider: "fish" } };
  expect(providerKeys({ providers, env: { GEMINI_API_KEY: "g" } }).stt).toEqual({ provider: "google", apiKey: "g" });
  expect(providerKeys({ providers, env: { GEMINI_API_KEY: "g", ELEVENLABS_API_KEY: "e" } }).stt).toEqual({ provider: "elevenlabs", apiKey: "e" });
});

test("the ElevenLabs TTS provider is probed at its own model list with its key as a header (s-voice-1)", async () => {
  const { calls, fetchImpl } = recorder(200);
  const keys = providerKeys({
    providers: { stt: { provider: "google" }, llm: { provider: "google" }, tts: { provider: "elevenlabs" } },
    env: { GEMINI_API_KEY: "g", ELEVENLABS_API_KEY: "e" },
  });
  const probes = createProviderProbes({ fetch: fetchImpl, keys, clock: quietClock });

  expect(keys.tts).toEqual({ provider: "elevenlabs", apiKey: "e" });
  expect(await probes[2]!.check()).toBe("ok");
  expect(calls[0]?.url).toBe(ELEVENLABS_MODELS_URL);
  expect(calls[0]?.init?.headers).toEqual({ "xi-api-key": "e" });
  // Without the key there is no role to probe, so the probe fails without a call.
  expect(
    providerKeys({
      providers: { stt: { provider: "google" }, llm: { provider: "google" }, tts: { provider: "elevenlabs" } },
      env: {},
    }).tts,
  ).toBeUndefined();
});

test("the tts probe for omnivoice is unknown and calls no URL (k-tts-1)", async () => {
  const { calls, fetchImpl } = recorder(200);
  const keys = providerKeys({
    providers: { stt: { provider: "google" }, llm: { provider: "google" }, tts: { provider: "omnivoice" } },
    env: { GEMINI_API_KEY: "g", OMNIVOICE_API_KEY: "o", OMNIVOICE_URL: "https://tts.example.test/v1/tts" },
  });
  const probes = createProviderProbes({ fetch: fetchImpl, keys, clock: quietClock });

  // The owner's service has no free GET to probe with, so the probe changes no state and calls
  // nothing; a sentence that cannot start is Fish's, not a health line's.
  expect(await probes[2].check()).toBe("unknown");
  expect(calls.length).toBe(0);
});

test("the omnivoice probe fails without a call when its key or a valid address is missing (k-omnivoice-url-1)", async () => {
  const cases: Record<string, string>[] = [
    { OMNIVOICE_API_KEY: "o" },
    { OMNIVOICE_URL: "https://tts.example.test/v1/tts" },
    { OMNIVOICE_API_KEY: "o", OMNIVOICE_URL: "http://tts.example.test/v1/tts" },
  ];
  for (const env of cases) {
    const { calls, fetchImpl } = recorder(200);
    const keys = providerKeys({
      providers: { stt: { provider: "google" }, llm: { provider: "google" }, tts: { provider: "omnivoice" } },
      env: { GEMINI_API_KEY: "g", ...env },
    });
    expect(keys.tts, JSON.stringify(env)).toBeUndefined();
    expect(await createProviderProbes({ fetch: fetchImpl, keys, clock: quietClock })[2].check()).toBe("failed");
    expect(calls.length).toBe(0);
  }
});

test("a magpie controller is probed at its own /models endpoint with its key as a header (s-ctl-1)", () => {
  const keys = providerKeys({ providers: { stt: { provider: "google" }, llm: { provider: "magpie" }, tts: { provider: "fish" } },
    env: {}, magpie: { baseUrl: "http://127.0.0.1:18080/v1/", apiKey: "k" } });
  expect(keys.llm).toEqual({ provider: "magpie", baseUrl: "http://127.0.0.1:18080/v1/", apiKey: "k" });
  expect(providerKeys({ providers: { stt: { provider: "google" }, llm: { provider: "magpie" }, tts: { provider: "fish" } }, env: {} }).llm).toBeUndefined();
});

// k-provstore-1: one provider block's model list.
const BLOCK_KEY = ["fixture", "block", "key", "0009"].join("-");
const block = (api: string, over: Partial<Pick<ProviderView, "baseUrl" | "models" | "modelAddress" | "key" | "skip">> = {}) =>
  ({ api, baseUrl: "https://llm.example.com/v1/", models: [] as ProviderView["models"], modelAddress: false, key: "set" as ProviderView["key"], ...over });
/** A fetch that answers every call with this status and body, and records the calls. */
const answering = (status: number, body: unknown, headers: Record<string, string> = {}) => {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
};

test("probeBlock sends one GET per API with the key as that API's header, no key header without a key, and follows no redirect", async () => {
  const signal = new AbortController().signal;
  const cases: [string, string, Record<string, string>][] = [
    ["openai-completions", "https://llm.example.com/v1/models", { Authorization: `Bearer ${BLOCK_KEY}` }],
    ["openai-responses", "https://llm.example.com/v1/models", { Authorization: `Bearer ${BLOCK_KEY}` }],
    ["anthropic-messages", "https://llm.example.com/v1/v1/models", { "x-api-key": BLOCK_KEY, "anthropic-version": "2023-06-01" }],
    ["google-generative-ai", "https://llm.example.com/v1/models", { "x-goog-api-key": BLOCK_KEY }],
  ];
  for (const [api, url, headers] of cases) {
    const { calls, fetchImpl } = answering(200, { data: [{ id: "a" }, { id: "b" }] });
    expect(await probeBlock(block(api), BLOCK_KEY, signal, { fetch: fetchImpl, clock: quietClock })).toEqual({ ok: true, status: 200, models: ["a", "b"] });
    expect(calls.map((call) => [call.url, call.init?.headers, call.init?.redirect, call.init?.method])).toEqual([[url, headers, "manual", "GET"]]);
  }
  const bare = answering(200, { models: [{ name: "models/gemini-x" }] });
  expect(await probeBlock(block("google-generative-ai"), undefined, signal, { fetch: bare.fetchImpl, clock: quietClock })).toEqual({ ok: true, status: 200, models: ["gemini-x"] });
  expect(bare.calls[0]?.init?.headers).toEqual({});
  const anthropic = answering(200, { data: [] });
  await probeBlock(block("anthropic-messages"), undefined, signal, { fetch: anthropic.fetchImpl, clock: quietClock });
  expect(anthropic.calls[0]?.init?.headers).toEqual({ "anthropic-version": "2023-06-01" });
  const many = answering(200, { data: Array.from({ length: 250 }, (_, n) => ({ id: `m${n}` })) });
  expect((await probeBlock(block("openai-completions"), BLOCK_KEY, signal, { fetch: many.fetchImpl, clock: quietClock })).models).toHaveLength(200);
});

test("probeBlock sends nothing when a model has its own address or the reader skips a block with a key, stops at a redirect, and never puts the key in an error", async () => {
  const signal = new AbortController().signal;
  // A block with a key that k-provall-1's reader skips: the key goes nowhere and the reason is the error.
  const skipped = answering(200, { data: [] });
  for (const skip of ["headers", "address resolved by pi"]) {
    expect(await probeBlock(block("openai-completions", { skip }), BLOCK_KEY, signal, { fetch: skipped.fetchImpl, clock: quietClock }))
      .toEqual({ ok: false, status: 0, models: [], error: "the gateway does not call this provider" });
  }
  // `api <api>` stops a block only when it has models or its api is none of the gateway's four.
  expect(await probeBlock(block("openai-completions", { skip: "api openai-completions", models: [{ id: "m1" }] }), BLOCK_KEY, signal, { fetch: skipped.fetchImpl, clock: quietClock }))
    .toMatchObject({ ok: false, error: "the gateway does not call this provider" });
  expect(await probeBlock(block("bedrock-converse-stream", { skip: "api bedrock-converse-stream" }), BLOCK_KEY, signal, { fetch: skipped.fetchImpl, clock: quietClock }))
    .toMatchObject({ ok: false, error: "the gateway does not call this provider" });
  // The reader's text can hold the block's own api value, a pasted key among them: the error is fixed text.
  const token = ["abcdefgh", "ijklmnop", "qrstuvwx"].join("");
  const named = await probeBlock(block(token, { skip: `api ${token}`, models: [{ id: "m1" }] }), BLOCK_KEY, signal, { fetch: skipped.fetchImpl, clock: quietClock });
  expect(named).toEqual({ ok: false, status: 0, models: [], error: "the gateway does not call this provider" });
  expect(JSON.stringify(named)).not.toContain(token);
  expect(skipped.calls).toEqual([]);
  // A block with no models on a gateway API is probed: its model list is what the Test button reads.
  expect(await probeBlock(block("openai-completions", { skip: "api openai-completions" }), BLOCK_KEY, signal, { fetch: skipped.fetchImpl, clock: quietClock }))
    .toMatchObject({ ok: true });
  expect(skipped.calls.map((call) => call.url)).toEqual(["https://llm.example.com/v1/models"]);
  skipped.calls.length = 0;
  // A block with no key carries no key header, so the reader's skip does not stop it.
  expect(await probeBlock(block("openai-completions", { key: "none", skip: "no key" }), undefined, signal, { fetch: skipped.fetchImpl, clock: quietClock }))
    .toMatchObject({ ok: true });
  expect(skipped.calls).toHaveLength(1);
  const own = answering(200, { data: [] });
  expect(await probeBlock(block("openai-completions", { modelAddress: true }), BLOCK_KEY, signal, { fetch: own.fetchImpl, clock: quietClock }))
    .toEqual({ ok: false, status: 0, models: [], error: "a model has its own address" });
  expect(own.calls).toEqual([]);
  const moved = answering(302, "", { location: "https://elsewhere.example.com/models" });
  expect(await probeBlock(block("anthropic-messages"), BLOCK_KEY, signal, { fetch: moved.fetchImpl, clock: quietClock }))
    .toEqual({ ok: false, status: 302, models: [], error: "redirect" });
  expect(moved.calls).toHaveLength(1);
  // A provider that echoes the key in its error body: only the status is said.
  const echo = answering(401, { error: `invalid key ${BLOCK_KEY}` });
  const rejected = await probeBlock(block("openai-completions"), BLOCK_KEY, signal, { fetch: echo.fetchImpl, clock: quietClock });
  expect(rejected).toEqual({ ok: false, status: 401, models: [], error: "the endpoint answered 401" });
  const failing = (async () => {
    throw new Error(`connect failed with ${BLOCK_KEY}`);
  }) as unknown as typeof fetch;
  const thrown = await probeBlock(block("openai-completions"), BLOCK_KEY, signal, { fetch: failing, clock: quietClock });
  expect(thrown).toEqual({ ok: false, status: 0, models: [], error: "the request failed" });
  expect(await probeBlock(block("openai-completions", { baseUrl: "file:///etc" }), BLOCK_KEY, signal, { fetch: failing, clock: quietClock }))
    .toMatchObject({ ok: false, error: "the provider has no http: or https: address" });
  expect(await probeBlock(block("bedrock-converse-stream"), BLOCK_KEY, signal, { fetch: failing, clock: quietClock }))
    .toMatchObject({ ok: false, error: "the provider's api has no model list here" });
});

test("probeBlock leaves out a model id that holds the key it sent, before it caps the list (k-provtools-1)", async () => {
  const signal = new AbortController().signal;
  // A 200 list that echoes the key in two ids: the other ids come back in order, and never the key.
  const echo = answering(200, { data: [{ id: "m1" }, { id: `echo-${BLOCK_KEY}` }, { id: `${BLOCK_KEY}-tail` }, { id: "m2" }] });
  const answer = await probeBlock(block("openai-completions"), BLOCK_KEY, signal, { fetch: echo.fetchImpl, clock: quietClock });
  expect(answer).toEqual({ ok: true, status: 200, models: ["m1", "m2"] });
  expect(JSON.stringify(answer)).not.toContain(BLOCK_KEY);
  // The filter runs before the cap: 201 ids whose first holds the key still fill the list of 200.
  const many = answering(200, { data: [{ id: BLOCK_KEY }, ...Array.from({ length: 200 }, (_, n) => ({ id: `m${n}` }))] });
  const capped = await probeBlock(block("openai-completions"), BLOCK_KEY, signal, { fetch: many.fetchImpl, clock: quietClock });
  expect(capped.models).toHaveLength(200);
  expect(capped.models).not.toContain(BLOCK_KEY);
  // A probe that sent no key has no key to leave out, so an id that looks like one stays.
  const bare = answering(200, { data: [{ id: BLOCK_KEY }] });
  expect((await probeBlock(block("openai-completions", { key: "none" }), undefined, signal, { fetch: bare.fetchImpl, clock: quietClock })).models).toEqual([BLOCK_KEY]);
});

test("probeBlock ends when its signal aborts and when its timer fires, before the answer and while its body is read", async () => {
  // A fetch that waits until its signal aborts, then rejects as fetch does (an AbortError).
  const hanging = ((_input: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
  })) as unknown as typeof fetch;
  const owner = new AbortController();
  const pending = probeBlock(block("openai-completions"), BLOCK_KEY, owner.signal, { fetch: hanging, clock: quietClock });
  owner.abort();
  expect(await pending).toEqual({ ok: false, status: 0, models: [], error: "timed out or stopped" });
  // The answer's headers arrive in time and its body stalls: an abort while it is read is a timeout, not "not JSON".
  const stalling = ((_input: string | URL | Request, init?: RequestInit) => Promise.resolve(new Response(new ReadableStream<Uint8Array>({
    start(body) {
      body.enqueue(new TextEncoder().encode('{"data":['));
      init?.signal?.addEventListener("abort", () => body.error(new DOMException("aborted", "AbortError")));
    },
  }), { status: 200 }))) as unknown as typeof fetch;
  const later = () => new Promise((resolve) => setTimeout(resolve, 5));
  const reader = new AbortController();
  const reading = probeBlock(block("openai-completions"), BLOCK_KEY, reader.signal, { fetch: stalling, clock: quietClock });
  await later();
  reader.abort();
  expect(await reading).toEqual({ ok: false, status: 0, models: [], error: "timed out or stopped" });
  let deadline = () => {};
  const held = { now: () => 0, setTimer: (fire: () => void) => { deadline = fire; return 0; }, clearTimer: () => {} };
  const timed = probeBlock(block("openai-completions"), BLOCK_KEY, new AbortController().signal, { fetch: stalling, clock: held });
  await later();
  deadline();
  expect(await timed).toEqual({ ok: false, status: 0, models: [], error: "timed out or stopped" });
  const firing = { now: () => 0, setTimer: (fire: () => void) => { queueMicrotask(fire); return 0; }, clearTimer: () => {} };
  expect(await probeBlock(block("openai-completions"), BLOCK_KEY, new AbortController().signal, { fetch: hanging, clock: firing }))
    .toEqual({ ok: false, status: 0, models: [], error: "timed out or stopped" });
});
