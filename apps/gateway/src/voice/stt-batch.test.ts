// Proves whole recordings follow the live STT pick, retry failures (not silence), and redact errors.
import { expect, spyOn, test } from "bun:test";
import { config } from "../config";
import { STT_MODELS } from "../config/model-lists";
import { saveConfig } from "../config/store";
import { sttOrder } from "./speech";
import { batchStt, transcribeGemini, wav } from "./stt-batch";

const GEMINI_KEY = "gemini-test-key";
const ELEVEN_KEY = "elevenlabs-test-key";
const base = { geminiKey: GEMINI_KEY, readStt: () => STT_MODELS[0] };
// The literal, not a constant of the module, so a changed model fails this file (d-sttfirst-1).
const ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent";
const PROMPT =
  "Transcribe the speech in this audio word for word, in the language it is spoken in. Reply with the transcript only. If there is no speech, reply with nothing.";

/** One second of 16 kHz PCM: the size the WAV header test counts. */
const oneSecond = () => new Int16Array(16000).fill(7);

/** A Gemini answer of the shape the module reads the transcript from. */
const geminiText = (text: string) => Response.json({ candidates: [{ content: { parts: [{ text }] } }] });

/** A 200 whose body stops arriving: a real stream that fails the way a read timeout does (T12). */
const brokenBody = () =>
  new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"candidates":'));
        controller.error(new DOMException("The operation timed out.", "TimeoutError"));
      },
    }),
    { status: 200 },
  );

/** The thrown value of a call that must reject, so the test can say which failure it got. */
const rejection = (run: Promise<unknown>): Promise<unknown> => run.catch((thrown: unknown) => thrown);

/** What one call of the fake fetch received: a JSON string, or the form ElevenLabs takes. */
type Call = { url: string; headers: Headers; body: unknown };

/** A fetch that records every request and answers through `answer`; nothing here reaches the network. */
const recorder = (answer: (call: Call, index: number) => Promise<Response>) => {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(input), headers: new Headers(init?.headers), body: init?.body };
    calls.push(call);
    return answer(call, calls.length - 1);
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
};

/** The `stt_batch` lines a run emitted, without their timing and audio length. */
const linesOf = (stages: { stage: string; fields: Record<string, unknown> | undefined }[]) =>
  stages.filter((line) => line.stage === "stt_batch").map((line) => line.fields);

/** A stage sink that keeps every line in order. */
const sink = (stages: { stage: string; fields: Record<string, unknown> | undefined }[]) =>
  (stage: string, fields?: Record<string, unknown>) => void stages.push({ stage, fields });

test("wav wraps the samples in a 44-byte RIFF/WAVE header of PCM 16 kHz mono 16-bit", () => {
  const bytes = wav(oneSecond());
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (offset: number) => Buffer.from(bytes.subarray(offset, offset + 4)).toString("latin1");
  // 1 s of 16 kHz 16-bit mono is 32000 bytes of samples behind the 44-byte header.
  expect(bytes).toHaveLength(32044);
  expect(tag(0)).toBe("RIFF");
  expect(tag(8)).toBe("WAVE");
  expect(tag(12)).toBe("fmt ");
  expect(tag(36)).toBe("data");
  expect(view.getUint32(16, true)).toBe(16);
  expect(view.getUint16(20, true)).toBe(1);
  expect(view.getUint16(22, true)).toBe(1);
  expect(view.getUint32(24, true)).toBe(16000);
  expect(view.getUint32(28, true)).toBe(32000);
  expect(view.getUint16(32, true)).toBe(2);
  expect(view.getUint16(34, true)).toBe(16);
  expect(view.getUint32(40, true)).toBe(32000);
  expect(view.getInt16(44, true)).toBe(7);
});

test("a Gemini text answer is the transcript, asked on the pinned model with the audio inline", async () => {
  const pcm = new Int16Array([1, -2, 3]);
  const { calls, fetchImpl } = recorder(async () => geminiText(" 我回来了 "));
  const stages: { stage: string; fields: Record<string, unknown> | undefined }[] = [];
  const transcribe = batchStt({ ...base, onStage: sink(stages), fetchImpl });
  expect(await transcribe(pcm)).toEqual({ text: "我回来了" });
  expect(calls).toHaveLength(1);
  expect(calls[0]!.url).toBe(ENDPOINT);
  // The key is a header, never a query parameter the URL would leak into a log.
  expect(calls[0]!.headers.get("x-goog-api-key")).toBe(GEMINI_KEY);
  expect(calls[0]!.url).not.toContain(GEMINI_KEY);
  const body = JSON.parse(String(calls[0]!.body)) as {
    contents: { role: string; parts: ({ text?: string } | { inlineData?: { mimeType?: string; data?: string } })[] }[];
  };
  expect(body.contents[0]!.role).toBe("user");
  expect(body.contents[0]!.parts[0]).toEqual({ text: PROMPT });
  const part = body.contents[0]!.parts[1] as { inlineData: { mimeType: string; data: string } };
  expect(part.inlineData.mimeType).toBe("audio/wav");
  expect(Buffer.from(part.inlineData.data, "base64").equals(Buffer.from(wav(pcm)))).toBe(true);
  expect(linesOf(stages)).toEqual([{ provider: "gemini", ok: true, ms: expect.any(Number), audio_ms: 0 }]);
});

test("an ElevenLabs text answer is the transcript, and Gemini is never fetched", async () => {
  const pcm = new Int16Array([1, -2, 3]);
  const { calls, fetchImpl } = recorder(async () => Response.json({ text: " 我回来了 " }));
  const stages: { stage: string; fields: Record<string, unknown> | undefined }[] = [];
  const transcribe = batchStt({ ...base, elevenLabsKey: ELEVEN_KEY, onStage: sink(stages), fetchImpl });
  expect(await transcribe(pcm)).toEqual({ text: "我回来了" });
  expect(calls).toHaveLength(1);
  expect(calls[0]!.url).toBe("https://api.elevenlabs.io/v1/speech-to-text");
  expect(calls[0]!.headers.get("xi-api-key")).toBe(ELEVEN_KEY);
  // ElevenLabs gets the same recording, whole, as the form its batch endpoint takes.
  const file = (calls[0]!.body as FormData).get("file");
  expect(file).toBeInstanceOf(Blob);
  expect(new Uint8Array(await (file as Blob).arrayBuffer())).toEqual(
    new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength),
  );
  expect(linesOf(stages)).toEqual([{ provider: "elevenlabs", ok: true, ms: expect.any(Number), audio_ms: 0 }]);
});

test("a clean empty ElevenLabs answer is a dropped note and never reaches Gemini", async () => {
  const { calls, fetchImpl } = recorder(async () => Response.json({ text: "" }));
  const stages: { stage: string; fields: Record<string, unknown> | undefined }[] = [];
  const transcribe = batchStt({ ...base, elevenLabsKey: ELEVEN_KEY, onStage: sink(stages), fetchImpl });
  const pcm = new Int16Array(16000);
  expect(await transcribe(pcm)).toEqual({ empty: "dropped", spokenMs: 1000 });
  expect(calls).toHaveLength(1);
  expect(linesOf(stages)).toEqual([
    { provider: "elevenlabs", ok: false, ms: expect.any(Number), audio_ms: 1000, message: "empty transcript" },
  ]);
});

test("a failed ElevenLabs call falls back to Gemini with the same PCM when its key is set", async () => {
  const pcm = new Int16Array([4, 5, 6]);
  const { calls, fetchImpl } = recorder(async (_call, index) => {
    if (index === 0) return new Response("overloaded", { status: 500 });
    return geminiText(" 听见了 ");
  });
  const stages: { stage: string; fields: Record<string, unknown> | undefined }[] = [];
  const transcribe = batchStt({ ...base, elevenLabsKey: ELEVEN_KEY, onStage: sink(stages), fetchImpl });
  expect(await transcribe(pcm)).toEqual({ text: "听见了" });
  expect(calls[0]!.url).toBe("https://api.elevenlabs.io/v1/speech-to-text");
  expect(calls[1]!.url).toBe(ENDPOINT);
  expect(calls[1]!.headers.get("x-goog-api-key")).toBe(GEMINI_KEY);
  // Gemini gets the same recording, whole, as the WAV its endpoint takes.
  const body = JSON.parse(String(calls[1]!.body)) as {
    contents: { parts: ({ text?: string } | { inlineData?: { mimeType?: string; data?: string } })[] }[];
  };
  const part = body.contents[0]!.parts[1] as { inlineData: { data: string } };
  expect(Buffer.from(part.inlineData.data, "base64").equals(Buffer.from(wav(pcm)))).toBe(true);
  expect(linesOf(stages)).toEqual([
    { provider: "elevenlabs", ok: false, ms: expect.any(Number), audio_ms: 0, message: "elevenlabs stt failed: 500 overloaded" },
    { provider: "gemini", ok: true, ms: expect.any(Number), audio_ms: 0 },
  ]);
  // No stage line holds either key.
  expect(JSON.stringify(linesOf(stages))).not.toContain(GEMINI_KEY);
  expect(JSON.stringify(linesOf(stages))).not.toContain(ELEVEN_KEY);
});

test("a failed Gemini call with no ElevenLabs key throws the status and never the key", async () => {
  const { calls, fetchImpl } = recorder(async () => new Response(`bad key ${GEMINI_KEY}`, { status: 500 }));
  const stages: { stage: string; fields: Record<string, unknown> | undefined }[] = [];
  const transcribe = batchStt({ ...base, onStage: sink(stages), fetchImpl });
  const error = await transcribe(new Int16Array(160)).catch((thrown: unknown) => thrown);
  expect(error).toBeInstanceOf(Error);
  const message = (error as Error).message;
  expect(message).toContain("500");
  expect(message).not.toContain(GEMINI_KEY);
  expect(calls).toHaveLength(1);
  expect(linesOf(stages)).toHaveLength(1);
  expect(linesOf(stages)[0]).toMatchObject({ provider: "gemini", ok: false });
});

test("an unknown Gemini payload shape and a body that is not JSON are no words", async () => {
  const unknown = recorder(async () => Response.json({ candidates: [{ content: {} }] }));
  expect(await transcribeGemini(oneSecond(), GEMINI_KEY, AbortSignal.timeout(1000), unknown.fetchImpl)).toBe("");
  const broken = recorder(async () => new Response("not json", { status: 200 }));
  expect(await transcribeGemini(oneSecond(), GEMINI_KEY, AbortSignal.timeout(1000), broken.fetchImpl)).toBe("");
});

test("a failed ElevenLabs call with a Gemini failure too rejects with Gemini's error, never a key", async () => {
  const pcm = new Int16Array(16000);
  const { calls, fetchImpl } = recorder(async (_call, index) =>
    index === 0 ? new Response("overloaded", { status: 500 }) : brokenBody(),
  );
  const stages: { stage: string; fields: Record<string, unknown> | undefined }[] = [];
  const transcribe = batchStt({ ...base, elevenLabsKey: ELEVEN_KEY, onStage: sink(stages), fetchImpl });
  const error = await rejection(transcribe(pcm));
  // The fallback's failure is the last: the note's failure is Gemini's, without either key.
  expect((error as Error).message).toBe("The operation timed out.");
  expect((error as Error).message).not.toContain(GEMINI_KEY);
  expect((error as Error).message).not.toContain(ELEVEN_KEY);
  expect(calls).toHaveLength(2);
  expect(linesOf(stages)).toMatchObject([
    { provider: "elevenlabs", ok: false },
    { provider: "gemini", ok: false, message: "The operation timed out." },
  ]);
});

test("a Gemini 200 whose body fails with no ElevenLabs key rejects instead of dropping the note", async () => {
  const { calls, fetchImpl } = recorder(async () => brokenBody());
  const stages: { stage: string; fields: Record<string, unknown> | undefined }[] = [];
  const transcribe = batchStt({ ...base, onStage: sink(stages), fetchImpl });
  const error = await rejection(transcribe(new Int16Array(1600)));
  // No empty result: the reason the provider failed is what the owner's "failed" line carries.
  expect((error as Error).message).toBe("The operation timed out.");
  expect(calls).toHaveLength(1);
  expect(linesOf(stages)).toMatchObject([{ provider: "gemini", ok: false, message: "The operation timed out." }]);
});

test("batch reads the pick once per recording and follows sttOrder for both picks", async () => {
  // The two cloud picks; cohere-local's order is pinned in local-voice.test.ts.
  const picks = STT_MODELS.slice(0, 2);
  const { calls, fetchImpl } = recorder(async (call, index) =>
    index === 0 ? new Response("overloaded", { status: 500 })
      : call.url === ENDPOINT ? geminiText("ok") : Response.json({ text: "ok" }),
  );
  const transcribe = batchStt({ ...base, elevenLabsKey: ELEVEN_KEY, fetchImpl, readStt: () => picks.shift()! });
  for (const provider of ["elevenlabs", "google"]) {
    expect(await transcribe(oneSecond())).toEqual({ text: "ok" });
    const asked = calls.splice(0).map((call): string => call.url === ENDPOINT ? "Gemini" : "ElevenLabs");
    expect(asked).toEqual([...sttOrder(provider).transcribe]);
  }
  expect(picks).toEqual([]);
});

test("an ElevenLabs 200 whose body read its own deadline aborts falls back to Gemini, never as silence", async () => {
  // The batch builds each attempt's deadline itself, so the test hands those signals out: the abort
  // lands while the first provider reads its body, which it answers with "" (D11), and the deadline
  // check makes the failure it is, so Gemini hears the recording (stt-fallback.ts).
  const deadlines: AbortController[] = [];
  const timeout = spyOn(AbortSignal, "timeout").mockImplementation(() => {
    const controller = new AbortController();
    deadlines.push(controller);
    return controller.signal;
  });
  try {
    const { calls, fetchImpl } = recorder(async (_call, index) => {
      if (index === 1) return geminiText(" 听见了 ");
      return new Response(
        new ReadableStream({
          pull(stream) {
            deadlines[0]!.abort(new DOMException("The operation timed out.", "TimeoutError"));
            stream.error(deadlines[0]!.signal.reason);
          },
        }),
        { status: 200 },
      );
    });
    const stages: { stage: string; fields: Record<string, unknown> | undefined }[] = [];
    const transcribe = batchStt({ ...base, elevenLabsKey: ELEVEN_KEY, onStage: sink(stages), fetchImpl });
    expect(await transcribe(new Int16Array(1600))).toEqual({ text: "听见了" });
    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toBe("https://api.elevenlabs.io/v1/speech-to-text");
    expect(calls[1]!.url).toBe(ENDPOINT);
    expect(linesOf(stages)).toMatchObject([
      { provider: "elevenlabs", ok: false, message: "The operation timed out." },
      { provider: "gemini", ok: true },
    ]);
  } finally {
    timeout.mockRestore();
  }
});

test("voice.sttBatchModel is read on each recording on the same factory, starting from gemini-3.8-flash (k-localname-1)", async () => {
  const before = config.providers.sttBatchModel;
  saveConfig({ voice: { sttBatchModel: "gemini-3.8-flash" } });
  try {
    const { calls, fetchImpl } = recorder(async () => geminiText("ok"));
    const transcribe = batchStt({ ...base, fetchImpl, readStt: () => STT_MODELS[1] });
    expect(await transcribe(oneSecond())).toEqual({ text: "ok" });
    expect(calls[0]!.url).toBe(ENDPOINT);
    saveConfig({ voice: { sttBatchModel: "gemini-next-batch" } });
    expect(await transcribe(oneSecond())).toEqual({ text: "ok" });
    expect(calls[1]!.url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-next-batch:generateContent");
  } finally {
    saveConfig({ voice: { sttBatchModel: before } });
  }
});
