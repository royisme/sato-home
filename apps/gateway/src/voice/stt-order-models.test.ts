// Proves the /model STT order line names the models the real paths ask (k-localname-1): for the
// three picks without and with an ElevenLabs key and both streaming and whole-recording paths, every step is driven through fake
// fetch and sockets that record which model each provider was asked for; no network or model.
import { expect, test } from "bun:test";
import { STT_MODELS, type VoicePair } from "../config/model-lists";
import { sttOrderModels } from "./speech";
import { batchStt } from "./stt-batch";
import { hasElevenLabsKey } from "./stt-elevenlabs-live";
import { sttFactory } from "./stt-fallback";
import type { LiveSocket } from "./stt";

const GOOGLE: VoicePair["stt"] = STT_MODELS[1];
const ELEVEN: VoicePair["stt"] = STT_MODELS[0];
const COHERE: VoicePair["stt"] = STT_MODELS[2];
const PICKS: VoicePair["stt"][] = [GOOGLE, ELEVEN, COHERE];

/** `Gemini (model)` becomes `Gemini:model`; CohereLocal stays without a model. */
const named = (steps: readonly string[]): string[] => steps.map((step) => {
  const match = /^(.+) \(([^()]+)\)$/.exec(step);
  return match === null ? step : `${match[1]}:${match[2]}`;
});

const geminiModel = (url: string): string | undefined => /\/models\/([^/:]+):generateContent/.exec(url)?.[1];

/** A fetch that records what each STT provider was asked for and refuses every request. */
const recordingFetch = (asked: string[]): typeof fetch =>
  (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const model = geminiModel(url);
    if (model !== undefined) {
      asked.push(`Gemini:${model}`);
      return new Response("down", { status: 500 });
    }
    if (url === "https://api.elevenlabs.io/v1/speech-to-text") {
      asked.push(`ElevenLabs:${String((init?.body as FormData).get("model_id"))}`);
      return new Response("down", { status: 500 });
    }
    asked.push("CohereLocal");
    return new Response("down", { status: 500 });
  }) as typeof fetch;

class FakeSocket implements LiveSocket {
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

  accept() {
    this.readyState = 1;
    this.onopen?.();
  }

  serverClose() {
    this.readyState = 3;
    this.onclose?.({ code: 1011, reason: "test close" });
  }

  fail() {
    this.onerror?.();
  }
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const CASES = PICKS.flatMap((pick) =>
  ([["present", "eleven-test-key"], ["absent", undefined]] as const).map(([availability, key]) => [`${pick.provider} ${availability}`, pick, key] as const),
);

test.each(CASES)("streaming STT asks the models the order line names: %s", async (_label, pick, key) => {
  const asked: string[] = [];
  const fetchImpl = recordingFetch(asked);
  let geminiSocket: FakeSocket | undefined;
  let elevenSocket: FakeSocket | undefined;
  const make = sttFactory("gemini-test-key", key, () => pick, {
    fetchImpl,
    openGeminiSocket: () => {
      const socket = new FakeSocket();
      geminiSocket = socket;
      queueMicrotask(() => socket.accept());
      return socket;
    },
    openSocket: (url) => {
      const socket = new FakeSocket();
      elevenSocket = socket;
      asked.push(`ElevenLabs:${new URL(url).searchParams.get("model_id")}`);
      queueMicrotask(() => socket.fail());
      return socket;
    },
  });
  const turn = make({ onInterim: () => {} });
  turn.send(new Int16Array(1600).fill(1));
  const pending = turn.end(100);
  await tick();
  if (geminiSocket !== undefined) {
    const setup = JSON.parse(geminiSocket.sent[0] ?? "{}") as { setup?: { model?: string } };
    asked.push(`Gemini:${(setup.setup?.model ?? "").replace(/^models\//, "")}`);
    geminiSocket.serverClose();
  }
  await pending;
  expect(elevenSocket === undefined || elevenSocket.readyState === 3).toBe(true);
  expect(asked).toEqual(named(sttOrderModels(pick, hasElevenLabsKey(key)).stt));
});

test.each(CASES)("whole-recording STT asks the models the order line names: %s", async (_label, pick, key) => {
  const asked: string[] = [];
  const transcribe = batchStt({
    geminiKey: "gemini-test-key",
    ...(key === undefined ? {} : { elevenLabsKey: key }),
    readStt: () => pick,
    fetchImpl: recordingFetch(asked),
  });
  await expect(transcribe(new Int16Array(1600).fill(1))).rejects.toThrow();
  expect(asked).toEqual(named(sttOrderModels(pick, hasElevenLabsKey(key)).transcribe));
});
