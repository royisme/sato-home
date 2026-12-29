// Proves streaming STT follows the live pick, retries failed turns (even after a mid-utterance turnComplete) once, and never retries clean silence.
import { expect, test } from "bun:test";
import { config } from "../config";
import { STT_MODELS } from "../config/model-lists";
import { saveConfig } from "../config/store";
import { sttOrder } from "./speech";
import { SttTurn, type LiveSocket, type SttCallbacks, type Transcript } from "./stt";
import { FallbackSttTurn, sttFactory } from "./stt-fallback";

const KEY = "elevenlabs-test-key";

/** A frame of 20 ms at 16 kHz whose every sample is `value`; five frames are the provider's 100 ms. */
const frame = (value: number) => new Int16Array(320).fill(value);
const fiveFrames = () => [frame(1), frame(2), frame(3), frame(4), frame(5)];

/** What one call of the fake fetch received. */
type Call = { url: string; headers: Record<string, string>; form: FormData };

/** A fetch that records every request and answers with `answer()`; nothing here reaches the network. */
const recorder = (answer: () => Response) => {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      headers: (init?.headers ?? {}) as Record<string, string>,
      form: init?.body as FormData,
    });
    return answer();
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
};

/** The samples of the uploaded file, in wire order: proves the whole utterance arrived. */
const samplesOf = async (form: FormData): Promise<number[]> => {
  const file = form.get("file");
  const bytes = file instanceof Blob ? new Uint8Array(await file.arrayBuffer()) : new Uint8Array();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const samples: number[] = [];
  for (let i = 0; i + 1 < bytes.byteLength; i += 2) samples.push(view.getInt16(i, true));
  return samples;
};

/** A turn whose primary answers `end` with `respond`, reports its stages and records what it got. */
const makeTurn = (options: { respond: (callbacks: SttCallbacks) => Transcript; apiKey?: string; fetchImpl?: typeof fetch }) => {
  const stages: { stage: string; fields: Record<string, unknown> | undefined }[] = [];
  const passedOn: Int16Array[] = [];
  const turn = new FallbackSttTurn({
    callbacks: {
      onInterim: () => {},
      onStage: (stage, fields) => stages.push({ stage, fields }),
    },
    build: (callbacks) => ({
      send: (pcm: Int16Array) => void passedOn.push(pcm),
      end: async () => options.respond(callbacks),
      close: () => {},
    }),
    ...(options.apiKey === undefined ? {} : { apiKey: options.apiKey }),
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  });
  return { turn, stages, passedOn };
};

/** The single `stt_fallback` line, or undefined when the fallback never ran. */
const fallbackLine = (stages: { stage: string; fields?: Record<string, unknown> }[]) =>
  stages.find((line) => line.stage === "stt_fallback");

test("a timed-out primary hands every kept frame to ElevenLabs once, and its text is the result", async () => {
  const { calls, fetchImpl } = recorder(() => new Response(JSON.stringify({ text: " 你好 world " })));
  const { turn, stages, passedOn } = makeTurn({
    apiKey: KEY,
    fetchImpl,
    respond: (callbacks) => {
      callbacks.onStage?.("stt_timeout", { spoken_ms: 900 });
      return { empty: "dropped", spokenMs: 900 };
    },
  });
  const frames = fiveFrames();
  for (const sent of frames) turn.send(sent);

  expect(await turn.end(900)).toEqual({ text: "你好 world" });
  expect(passedOn).toEqual(frames);
  expect(calls).toHaveLength(1);
  expect(calls[0].url).toBe("https://api.elevenlabs.io/v1/speech-to-text");
  expect(calls[0].headers["xi-api-key"]).toBe(KEY);
  expect(calls[0].form.get("model_id")).toBe("scribe_v3");
  expect(calls[0].form.get("file_format")).toBe("pcm_s16le_16");
  expect(calls[0].form.get("language_code")).toBeNull();
  expect(await samplesOf(calls[0].form)).toEqual(frames.flatMap((sent) => [...sent]));
  // The primary's own line is passed on, and the fallback adds exactly one.
  expect(stages.map((line) => line.stage)).toEqual(["stt_timeout", "stt_fallback"]);
  expect(fallbackLine(stages)?.fields).toMatchObject({ ok: true, audio_ms: 100 });
  expect(typeof fallbackLine(stages)?.fields?.ms).toBe("number");
});

test("a clean empty answer is silence, echo or noise: no second provider hears it", async () => {
  const { calls, fetchImpl } = recorder(() => new Response(JSON.stringify({ text: "never used" })));
  const { turn, stages } = makeTurn({ apiKey: KEY, fetchImpl, respond: () => ({ empty: "dropped", spokenMs: 900 }) });
  for (const sent of fiveFrames()) turn.send(sent);

  expect(await turn.end(900)).toEqual({ empty: "dropped", spokenMs: 900 });
  expect(calls).toHaveLength(0);
  expect(fallbackLine(stages)).toBeUndefined();
});

test("a turn the primary transcribed never reaches the fallback", async () => {
  const { calls, fetchImpl } = recorder(() => new Response(JSON.stringify({ text: "never used" })));
  const { turn } = makeTurn({
    apiKey: KEY,
    fetchImpl,
    respond: (callbacks) => {
      callbacks.onStage?.("stt_error", { message: "socket closed" });
      return { text: "spoken once" };
    },
  });
  for (const sent of fiveFrames()) turn.send(sent);

  expect(await turn.end(900)).toEqual({ text: "spoken once" });
  expect(calls).toHaveLength(0);
});

test("a fallback that answers 500 keeps the turn empty and names no key", async () => {
  const fetchImpl = (async () =>
    new Response(`bad key ${KEY}`, { status: 500 })) as unknown as typeof fetch;
  const { turn, stages } = makeTurn({
    apiKey: KEY,
    fetchImpl,
    respond: (callbacks) => {
      callbacks.onStage?.("stt_error", { message: "api error" });
      return { empty: "dropped", spokenMs: 900 };
    },
  });
  for (const sent of fiveFrames()) turn.send(sent);

  expect(await turn.end(900)).toEqual({ empty: "dropped", spokenMs: 900 });
  const line = fallbackLine(stages)?.fields;
  expect(line).toMatchObject({ ok: false, audio_ms: 100 });
  expect(String(line?.message)).toContain("500");
  expect(String(line?.message)).not.toContain(KEY);
});

test("kept audio under the provider's 100 ms minimum is not sent", async () => {
  const { calls, fetchImpl } = recorder(() => new Response(JSON.stringify({ text: "never used" })));
  const { turn } = makeTurn({
    apiKey: KEY,
    fetchImpl,
    respond: (callbacks) => {
      callbacks.onStage?.("stt_error", { message: "socket closed" });
      return { empty: "dropped", spokenMs: 80 };
    },
  });
  for (const sent of fiveFrames().slice(0, 4)) turn.send(sent);

  expect(await turn.end(80)).toEqual({ empty: "dropped", spokenMs: 80 });
  expect(calls).toHaveLength(0);
});

/** A WebSocket that closes on demand, so the factory test builds a real `SttTurn` without dialing out. */
class ClosedSocket implements LiveSocket {
  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string | Uint8Array }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null;

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code: 1011, reason: "test close" });
  }

  receive(message: unknown) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
}

test("streaming reads the pick once per turn and follows sttOrder for both picks", async () => {
  const picks = [STT_MODELS[1], STT_MODELS[0]];
  const socket = new ClosedSocket();
  const asked: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    if (new URL(String(input)).hostname === "api.elevenlabs.io") {
      asked.push("ElevenLabs");
      return Response.json({ text: "fallback" });
    }
    asked.push("Gemini");
    return Response.json({ candidates: [{ content: { parts: [{ text: "fallback" }] } }] });
  }) as typeof fetch;
  const make = sttFactory("gemini-test-key", KEY, () => picks.shift()!, {
    openGeminiSocket: () => { asked.push("Gemini"); return socket; },
    openSocket: () => { asked.push("ElevenLabs"); return socket; },
    fetchImpl,
  });
  for (const provider of ["google", "elevenlabs"]) {
    socket.readyState = 0;
    const turn = make({ onInterim: () => {} });
    for (const sent of fiveFrames()) turn.send(sent);
    const pending = turn.end(900);
    socket.close();
    expect(await pending).toEqual({ text: "fallback" });
    expect(asked.splice(0)).toEqual([...sttOrder(provider).stt]);
  }
  expect(picks).toEqual([]);
});

test.each([undefined, ""])("without an ElevenLabs key (%s), both picks open Gemini Live alone", (key) => {
  // The two cloud picks; cohere-local always keeps Gemini in reserve (local-voice.test.ts).
  for (const pick of STT_MODELS.slice(0, 2)) {
    const socket = new ClosedSocket();
    const turn = sttFactory("gemini-test-key", key, () => pick, {
      openGeminiSocket: () => socket,
      openSocket: () => { throw new Error("no ElevenLabs key"); },
    })({ onInterim: () => {} });
    try {
      expect(turn).toBeInstanceOf(SttTurn);
      socket.onopen?.();
      expect(JSON.parse(socket.sent[0]!).setup.model).toBe("models/gemini-3.5-transcribe-live");
    } finally { turn.close(); }
  }
});

test.each([
  "before setupComplete",
  "after end",
  "clean turnComplete",
  "after a mid-utterance turnComplete",
])("Gemini %s only asks ElevenLabs batch if the turn failed", async (when) => {
  const socket = new ClosedSocket();
  const { calls, fetchImpl } = recorder(() => Response.json({ text: "from batch" }));
  const stages: string[] = [];
  const turn = sttFactory("gemini-test-key", KEY, () => STT_MODELS[1], {
    openGeminiSocket: () => socket,
    fetchImpl,
  })({ onInterim: () => {}, onStage: (stage) => stages.push(stage) });
  if (when !== "before setupComplete") {
    socket.readyState = 1;
    socket.onopen?.();
    socket.receive({ setupComplete: {} });
  }
  if (when === "after a mid-utterance turnComplete") {
    turn.send(frame(0));
    socket.receive({ serverContent: { turnComplete: true } });
  }
  for (const sent of fiveFrames()) turn.send(sent);
  const pending = turn.end(900);
  if (when === "clean turnComplete") {
    const before = stages.length;
    socket.receive({ serverContent: { turnComplete: true } });
    expect(await pending).toEqual({ empty: "dropped", spokenMs: 900 });
    expect(stages.slice(before)).toEqual(["stt_empty"]);
    expect(calls).toHaveLength(0);
    return;
  }
  socket.close();
  expect(await pending).toEqual({ text: "from batch" });
  expect(stages).toContain("stt_error");
  expect(calls.map((call) => call.url)).toEqual(["https://api.elevenlabs.io/v1/speech-to-text"]);
});

test("a failed live turn asks the saved voice.sttBatchModel on the same factory (k-localname-1)", async () => {
  const before = config.providers.sttBatchModel;
  saveConfig({ voice: { sttBatchModel: "gemini-3.8-flash" } });
  try {
    const urls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input);
      urls.push(url);
      if (url.includes("generativelanguage")) return Response.json({ candidates: [{ content: { parts: [{ text: "heard" }] } }] });
      return new Response("down", { status: 500 });
    }) as unknown as typeof fetch;
    const make = sttFactory("gemini-test-key", undefined, () => ({ provider: "cohere-local", model: "cohere-local" }), { fetchImpl });
    const first = make({ onInterim: () => {} });
    first.send(new Int16Array(1600).fill(1));
    expect(await first.end(100)).toEqual({ text: "heard" });
    const geminiUrls = () => urls.filter((url) => url.includes("generativelanguage"));
    expect(geminiUrls()[0]).toContain("/models/gemini-3.8-flash:generateContent");
    saveConfig({ voice: { sttBatchModel: "gemini-next-live" } });
    const second = make({ onInterim: () => {} });
    second.send(new Int16Array(1600).fill(2));
    expect(await second.end(100)).toEqual({ text: "heard" });
    expect(geminiUrls().at(-1)).toContain("/models/gemini-next-live:generateContent");
  } finally {
    saveConfig({ voice: { sttBatchModel: before } });
  }
});
