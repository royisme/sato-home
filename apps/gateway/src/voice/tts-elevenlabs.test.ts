// Proves the ElevenLabs request shape — voice, model, format, key placement, each sentence's language code — and the whole-sample carry of its PCM chunks.
import { expect, test } from "bun:test";
import {
  ELEVENLABS_VOICE_ID,
  elevenLabsSupportsAudioTags,
  elevenLabsUrl,
  resolveElevenLabsModel,
  sentenceLanguage,
  synthesize,
} from "./tts-elevenlabs";

const stream = (chunks: Uint8Array[]) =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    }),
  );

/** A fetch that records the request and answers with the given chunks. */
const recorder = (chunks: Uint8Array[] = [new Uint8Array([1, 2])]) => {
  const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: String(init?.body),
    });
    return stream(chunks);
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
};

const collect = async (
  fetchImpl: typeof fetch,
  options: { model?: string; voiceId?: string } = {},
  text = "hello",
) => {
  const chunks: Uint8Array[] = [];
  for await (const chunk of synthesize(text, new AbortController().signal, {
    apiKey: "secret-key",
    fetchImpl,
    ...options,
  })) {
    chunks.push(chunk);
  }
  return chunks;
};

test("the request pins the voice, the model and the PCM format, and the key stays in the header", async () => {
  const { calls, fetchImpl } = recorder();

  const chunks = await collect(fetchImpl, { model: "eleven_flash_v2_5" });

  expect(calls[0]?.url).toBe(
    `https://api.elevenlabs.io/v1/text-to-speech/${ELEVENLABS_VOICE_ID}/stream?output_format=pcm_16000`,
  );
  expect(calls[0]?.headers["xi-api-key"]).toBe("secret-key");
  expect(JSON.parse(calls[0]?.body ?? "{}")).toEqual({ text: "hello", model_id: "eleven_flash_v2_5", language_code: "en" });
  expect(chunks.map((chunk) => [...chunk])).toEqual([[1, 2]]);
});

test("a sentence carries the language of its own text", () => {
  expect(sentenceLanguage("明天会下雨")).toBe("zh");
  expect(sentenceLanguage("我在Costco买了牛奶")).toBe("zh");
  expect(sentenceLanguage("It will rain tomorrow")).toBe("en");
  expect(sentenceLanguage("123。")).toBeUndefined();
  expect(sentenceLanguage("こんにちは")).toBeUndefined();
  expect(sentenceLanguage("안녕하세요")).toBeUndefined();
});

test("ElevenLabs gets the language except on multilingual_v2", async () => {
  const { calls, fetchImpl } = recorder();

  await collect(fetchImpl, { model: "eleven_flash_v2_5" }, "明天会下雨");
  await collect(fetchImpl, { model: "eleven_multilingual_v2" }, "明天会下雨");

  expect(JSON.parse(calls[0]?.body ?? "{}")).toEqual({
    text: "明天会下雨",
    model_id: "eleven_flash_v2_5",
    language_code: "zh",
  });
  expect(JSON.parse(calls[1]?.body ?? "{}")).toEqual({ text: "明天会下雨", model_id: "eleven_multilingual_v2" });
});

test("the owner's voice is the default; a given voice id is the one in the url", async () => {
  const { calls, fetchImpl } = recorder();

  await collect(fetchImpl, { model: "eleven_flash_v2_5" });
  await collect(fetchImpl, { model: "eleven_flash_v2_5", voiceId: "owner-voice" });

  expect(calls[0]?.url).toContain(`/${ELEVENLABS_VOICE_ID}/stream`);
  expect(calls[1]?.url).toContain("/owner-voice/stream");
  expect(elevenLabsUrl("owner-voice")).toBe(
    "https://api.elevenlabs.io/v1/text-to-speech/owner-voice/stream?output_format=pcm_16000",
  );
});

test("a chunk that ends mid-sample is carried into the next one, so every chunk is whole samples", async () => {
  const { fetchImpl } = recorder([new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])]);

  const chunks = await collect(fetchImpl, { model: "eleven_flash_v2_5" });

  expect(chunks.map((chunk) => [...chunk])).toEqual([[1, 2], [3, 4]]);
});

test("a failure names the status, never the key", async () => {
  const fetchImpl = (async () => new Response("no credit", { status: 402 })) as unknown as typeof fetch;

  const failure = synthesize("hello", new AbortController().signal, {
    apiKey: "secret-key",
    model: "eleven_flash_v2_5",
    fetchImpl,
  });

  let message = "";
  try {
    await failure.next();
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  expect(message).toBe("elevenlabs tts failed: 402 no credit");
  expect(message).not.toContain("secret-key");
});

test("audio tags are enabled for Eleven v3 and newer only, and resolveElevenLabsModel keeps valid ids", () => {
  for (const id of ["eleven_v3", "eleven_v3_conversational", "eleven_v4", "eleven_v4_turbo", "eleven_v5", "eleven_v10"]) {
    expect(elevenLabsSupportsAudioTags(id)).toBe(true);
  }
  for (const id of ["eleven_flash_v2_5", "eleven_turbo_v2_5", "eleven_multilingual_v2", "eleven_turbo_v2", "eleven_v3beta"]) {
    expect(elevenLabsSupportsAudioTags(id)).toBe(false);
  }
  expect(resolveElevenLabsModel("eleven_v4_turbo")).toBe("eleven_v4_turbo");
  expect(resolveElevenLabsModel("s2.1-pro-free")).toBe("eleven_flash_v2_5");
  expect(resolveElevenLabsModel("eleven_v4_turbo", "eleven_v3")).toBe("eleven_v3");
});
