// Proves the TTS stream carries a mid-sample chunk into the next one and pins the model and voice in its request.
import { expect, test } from "bun:test";
import { FISH_REFERENCE_ID, synthesize } from "./tts";

const stream = (chunks: Uint8Array[]) =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    }),
  );

const fakeFetch = (response: Response) => (async () => response) as unknown as typeof fetch;

const collect = async (text: string, fetchImpl: typeof fetch, apiKey = "test-key") => {
  const chunks: Uint8Array[] = [];
  for await (const chunk of synthesize(text, new AbortController().signal, { apiKey, fetchImpl })) chunks.push(chunk);
  return chunks;
};

/** The `reference_id` one failing request carried, without ever reading the response. */
const referenceIdOf = async (options: { apiKey: string; voiceId?: string }) => {
  let body = "{}";
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    body = String(init.body);
    return new Response("no credit", { status: 402 });
  }) as unknown as typeof fetch;
  await expect(
    synthesize("hi", new AbortController().signal, { ...options, fetchImpl }).next(),
  ).rejects.toThrow("fish tts failed");
  return (JSON.parse(body) as { reference_id: string }).reference_id;
};

test("a chunk that ends mid-sample is carried into the next one, so every chunk is whole samples", async () => {
  const chunks = await collect("你好", fakeFetch(stream([new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])])));

  expect(chunks.map((chunk) => [...chunk])).toEqual([
    [1, 2],
    [3, 4],
  ]);
});

test("the request pins the model and the owner's voice, and a failure names the status, not the key", async () => {
  let request: { headers: Record<string, string>; body: string } | undefined;
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    request = { headers: init.headers as Record<string, string>, body: String(init.body) };
    return new Response("no credit", { status: 402 });
  }) as unknown as typeof fetch;

  const failure = synthesize("hello", new AbortController().signal, { apiKey: "secret-key", fetchImpl });
  await expect(failure.next()).rejects.toThrow("fish tts failed: 402 no credit");

  expect(request?.headers.model).toBe("s2.1-pro-free");
  expect(request?.headers.Authorization).toBe("Bearer secret-key");
  expect(JSON.parse(request?.body ?? "{}")).toEqual({
    text: "hello",
    format: "pcm",
    sample_rate: 16000,
    reference_id: FISH_REFERENCE_ID,
  });
});

test("a given voice id is the reference_id", async () => {
  expect(await referenceIdOf({ apiKey: "secret-key", voiceId: "owner-voice" })).toBe("owner-voice");
});

test("without a voice id the default voice speaks", async () => {
  expect(await referenceIdOf({ apiKey: "secret-key" })).toBe(FISH_REFERENCE_ID);
});
