// Checks the local voice services on real loopback HTTP servers (no fakes of fetch): Qwen3-TTS's WAV
// becomes 16 kHz PCM16 and a sentence it cannot start goes down the speech chain to Fish; Cohere ASR
// gets a multipart WAV, a failure goes to Gemini in sttOrder's order; the probes read each /health.
// The last test transcribes a real recording on the running service at 127.0.0.1:18091, run only when HOMEAGENT_TEST_VOICE_WAV names a recording and the service is up.
import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { config } from "../config";
import { saveConfig } from "../config/store";
import { STT_MODELS } from "../config/model-lists";
import { createProviderProbes, providerKeys } from "../ops/provider-probes";
import { sttOrder } from "./speech";
import { batchStt } from "./stt-batch";
import { sttFactory } from "./stt-fallback";
import { CohereLocalSttTurn, LOCAL_COHERE_STT_URL, transcribeCohereLocal } from "./stt-local-cohere";
import { extractBreezeDirectives, synthesizeBreezeLocal, wavToPcm16k } from "./tts-local-breeze";
import { createTts, speechCardLine, voicedText } from "./tts-provider";

const COHERE = STT_MODELS[2];
const VOICE_23 = process.env.HOMEAGENT_TEST_VOICE_WAV ?? "";
const servers: { stop(force?: boolean): unknown }[] = [];
const envBefore = { tts: process.env.HOMEAGENT_BREEZE_TTS_URL, stt: process.env.HOMEAGENT_COHERE_STT_URL };

afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
  for (const [name, value] of [["HOMEAGENT_BREEZE_TTS_URL", envBefore.tts], ["HOMEAGENT_COHERE_STT_URL", envBefore.stt]] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

/** A loopback server; its base URL. */
const serve = (fetch: (request: Request) => Response | Promise<Response>): string => {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch });
  servers.push(server);
  return `http://127.0.0.1:${server.port}`;
};

/** A base URL nothing listens on: a server started and stopped at once. */
const deadUrl = (): string => {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const url = `http://127.0.0.1:${server.port}`;
  server.stop(true);
  return url;
};

/** A PCM16 WAV of `frames` frames at `rate`; sample `i` of channel `c` is `value(i, c)`. */
const wavOf = (rate: number, frames: number, channels = 1, value = (i: number, _c: number) => (i % 100) * 100) => {
  const bytes = new Uint8Array(44 + frames * channels * 2);
  const view = new DataView(bytes.buffer);
  bytes.set(new TextEncoder().encode("RIFF"), 0);
  view.setUint32(4, bytes.byteLength - 8, true);
  bytes.set(new TextEncoder().encode("WAVEfmt "), 8);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  bytes.set(new TextEncoder().encode("data"), 36);
  view.setUint32(40, frames * channels * 2, true);
  for (let i = 0; i < frames; i++) for (let c = 0; c < channels; c++) view.setInt16(44 + (i * channels + c) * 2, value(i, c), true);
  return bytes;
};

const samplesOf = (pcm: Uint8Array) => new Int16Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength));
const collect = async (chunks: AsyncIterable<Uint8Array>) => {
  const all: Uint8Array[] = [];
  for await (const chunk of chunks) all.push(chunk);
  return all;
};

test("wavToPcm16k resamples 24 kHz, averages stereo, keeps 16 kHz and refuses what is not PCM16", () => {
  expect(wavToPcm16k(wavOf(24_000, 2400)).byteLength).toBe(1600 * 2);
  const same = wavOf(16_000, 800);
  expect(wavToPcm16k(same)).toEqual(same.slice(44));
  expect([...samplesOf(wavToPcm16k(wavOf(16_000, 4, 2, (_i, c) => (c === 0 ? 1000 : 3000))))]).toEqual([2000, 2000, 2000, 2000]);
  const float = wavOf(16_000, 10);
  new DataView(float.buffer).setUint16(20, 3, true);
  expect(() => wavToPcm16k(float)).toThrow("unsupported wav");
  expect(() => wavToPcm16k(new TextEncoder().encode("not audio at all"))).toThrow("not a RIFF/WAVE file");
});

test("synthesizeBreezeLocal posts speech with optional [语气 ...] extracted to instruct+cfg_scale and yields 200 ms 16 kHz PCM16", async () => {
  const bodies: unknown[] = [];
  const base = serve(async (request) => {
    bodies.push(await request.json());
    return new Response(wavOf(24_000, 24_000), { headers: { "content-type": "audio/wav" } });
  });
  const chunks = await collect(synthesizeBreezeLocal("你好。", new AbortController().signal, { url: `${base}/v1/audio/speech` }));
  await collect(synthesizeBreezeLocal("[语气 温柔亲昵，语速偏慢] [叹气] 今天回来抱抱我。", new AbortController().signal, { url: `${base}/v1/audio/speech` }));
  expect(bodies).toEqual([
    { model: "breeze-tts-2-q3-q4-offloadte", input: "你好。", response_format: "wav" },
    { model: "breeze-tts-2-q3-q4-offloadte", input: "[叹气] 今天回来抱抱我。", instruct: "温柔亲昵，语速偏慢", cfg_scale: 1.5, response_format: "wav" },
  ]);
  expect(chunks.map((chunk) => chunk.byteLength)).toEqual([6400, 6400, 6400, 6400, 6400]);
  expect(extractBreezeDirectives("[tone: warm, gentle] Hello!")).toEqual({ input: "Hello!", instruct: "warm, gentle" });
  expect(speechCardLine("breeze-local")).toContain("[语气 ...]");
  expect(voicedText("omnivoice", "[语气 温柔亲昵，语速偏慢] [叹气] 你好。")).toBe("你好。");
});

test("a sentence Breeze-TTS refuses (500) or cannot reach is spoken by Fish, with one line per skipped step", async () => {
  const fish = serve(() => new Response(new Uint8Array(3200)));
  const toFish: typeof fetch = Object.assign(
    (input: string | URL | Request, init?: RequestInit) => fetch(String(input).startsWith("https://api.fish.audio") ? `${fish}/v1/tts` : input, init),
    { preconnect: fetch.preconnect },
  );
  const before = { ...config.providers.tts };
  try {
    saveConfig({ voice: { tts: { provider: "breeze-local", model: "breeze-tts-2-q3-q4-offloadte" } } });
    for (const [base, reason] of [[serve(() => new Response("busy", { status: 500 })), "HTTP 500"], [deadUrl(), undefined]] as const) {
      process.env.HOMEAGENT_BREEZE_TTS_URL = `${base}/v1/audio/speech`;
      const lines: Record<string, unknown>[] = [];
      const tts = createTts({ fishApiKey: "fish-key", fetchImpl: toFish, onStage: (_stage, fields) => void lines.push(fields ?? {}) });
      const chunks = await collect(tts("你好。", new AbortController().signal));
      expect(chunks.reduce((total, chunk) => total + chunk.byteLength, 0)).toBe(3200);
      expect(lines.map((line) => [line.from, line.to])).toEqual([["breeze-local", "omnivoice"], ["omnivoice", "elevenlabs"], ["elevenlabs", "fish"]]);
      if (reason !== undefined) expect(lines[0]?.reason).toBe(reason);
    }
  } finally {
    saveConfig({ voice: { tts: before } });
  }
});

test("transcribeCohereLocal uploads a 16 kHz WAV as multipart and returns the trimmed text", async () => {
  const seen: { name: string; size: number; format: unknown }[] = [];
  const base = serve(async (request) => {
    const form = await request.formData();
    const file = form.get("file");
    if (!(file instanceof File)) return new Response("no file", { status: 400 });
    seen.push({ name: file.name, size: file.size, format: form.get("response_format") });
    return Response.json({ text: " 你好，世界 " });
  });
  const url = `${base}/v1/audio/transcriptions`;
  expect(await transcribeCohereLocal(new Int16Array(16_000), new AbortController().signal, fetch, url)).toBe("你好，世界");
  expect(seen).toEqual([{ name: "audio.wav", size: 44 + 32_000, format: "json" }]);
  const refused = serve(() => new Response("model loading", { status: 503 }));
  expect(transcribeCohereLocal(new Int16Array(16_000), new AbortController().signal, fetch, refused)).rejects.toThrow("cohere-local stt failed: 503 model loading");
});

test("CohereLocalSttTurn drops audio under 100 ms without a request and reports a failure as stt_error", async () => {
  let requests = 0;
  const url = serve(() => {
    requests += 1;
    return new Response("down", { status: 500 });
  });
  const stages: string[] = [];
  const turn = new CohereLocalSttTurn({ callbacks: { onInterim: () => {}, onStage: (stage) => void stages.push(stage) }, url });
  turn.send(new Int16Array(800));
  expect(await turn.end(50)).toEqual({ empty: "dropped", spokenMs: 50 });
  turn.send(new Int16Array(16_000));
  expect(await turn.end(1000)).toEqual({ empty: "dropped", spokenMs: 1000 });
  expect([requests, stages]).toEqual([1, ["stt_error"]]);
});

/** Sends Google and ElevenLabs requests to loopback servers, recording the order the providers were asked in. */
const cloudRig = (answers: { gemini: number; eleven: number }) => {
  const asked: string[] = [];
  const cohere = serve(() => {
    asked.push("CohereLocal");
    return new Response("down", { status: 500 });
  });
  const gemini = serve(() => {
    asked.push("Gemini");
    return answers.gemini === 200 ? Response.json({ candidates: [{ content: { parts: [{ text: "gemini heard" }] } }] }) : new Response("no", { status: answers.gemini });
  });
  const eleven = serve(() => {
    asked.push("ElevenLabs");
    return Response.json({ text: "eleven heard" });
  });
  process.env.HOMEAGENT_COHERE_STT_URL = `${cohere}/v1/audio/transcriptions`;
  const fetchImpl: typeof fetch = Object.assign(
    (input: string | URL | Request, init?: RequestInit) => {
      const host = new URL(String(input)).hostname;
      return fetch(host === "generativelanguage.googleapis.com" ? gemini : host === "api.elevenlabs.io" ? eleven : input, init);
    },
    { preconnect: fetch.preconnect },
  );
  return { asked, fetchImpl };
};

test("a live turn Cohere fails on is heard by Gemini once, in sttOrder's order", async () => {
  const { asked, fetchImpl } = cloudRig({ gemini: 200, eleven: 200 });
  const turn = sttFactory("gemini-test-key", "eleven-test-key", () => COHERE, { fetchImpl })({ onInterim: () => {} });
  turn.send(new Int16Array(16_000).fill(5));
  expect(await turn.end(1000)).toEqual({ text: "gemini heard" });
  expect(asked).toEqual([...sttOrder(COHERE.provider).stt]);
});

test("a whole recording Cohere and Gemini fail on is heard by ElevenLabs, in sttOrder's order", async () => {
  const { asked, fetchImpl } = cloudRig({ gemini: 500, eleven: 200 });
  const transcribe = batchStt({ geminiKey: "gemini-test-key", elevenLabsKey: "eleven-test-key", readStt: () => COHERE, fetchImpl });
  expect(await transcribe(new Int16Array(16_000).fill(5))).toEqual({ text: "eleven heard" });
  expect(asked).toEqual([...sttOrder(COHERE.provider).transcribe]);
});

test("the local services need no key: each probe reads its own /health", async () => {
  const paths: string[] = [];
  const base = serve((request) => {
    paths.push(new URL(request.url).pathname);
    return Response.json({ status: "ok" });
  });
  process.env.HOMEAGENT_COHERE_STT_URL = `${base}/v1/audio/transcriptions`;
  process.env.HOMEAGENT_BREEZE_TTS_URL = `${deadUrl()}/v1/audio/speech`;
  const keys = providerKeys({ providers: { stt: COHERE, llm: { provider: "google" }, tts: { provider: "breeze-local" } }, env: {} });
  expect([keys.stt?.provider, keys.tts?.provider]).toEqual(["cohere-local", "breeze-local"]);
  const probes = createProviderProbes({ fetch, keys });
  // The probes come in role order: stt, llm, tts.
  expect(await Promise.all([probes[0].check(), probes[2].check()])).toEqual(["ok", "failed"]);
  expect(paths).toEqual(["/health"]);
});

const liveHealth = new URL("/health", LOCAL_COHERE_STT_URL).href;
const live = existsSync(VOICE_23) && (await fetch(liveHealth, { signal: AbortSignal.timeout(1000) }).then((r) => r.ok, () => false));

test.skipIf(!live)("live: the running Cohere service on 127.0.0.1:18091 transcribes voice-23.wav as Chinese", async () => {
  const pcm = samplesOf(wavToPcm16k(new Uint8Array(readFileSync(VOICE_23))));
  const started = performance.now();
  const text = await transcribeCohereLocal(pcm, AbortSignal.timeout(30_000), fetch, LOCAL_COHERE_STT_URL);
  console.info(`cohere-local live: ${Math.round(performance.now() - started)} ms, ${text.length} chars: ${text}`);
  expect(text).toMatch(/\p{Script=Han}/u);
}, 35_000);
