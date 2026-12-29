// Proves the direct Google Gemini Decisions API judge's wire format, WAV encoding, 30 s audio cap, raw tone pass-through and error handling without network or model calls (k-geminidecision-1).
import { expect, test } from "bun:test";
import {
  addressedQuestion,
  formatJudgeConversation,
  GEMINI_DECISIONS_URL,
  JUDGE_NO_ENDPOINT,
  JUDGE_TIMEOUT,
  judgeWithGemini,
  TONE_CRITERIA,
} from "./gemini-decisions";

const KEY = ["AIza", "test", "gemini", "decision", "key"].join("-");
const baseInput = (signal = new AbortController().signal, audio?: Int16Array) => ({
  text: "明天要带伞吗",
  lines: [{ who: "owner" as const, text: "嗨" }, { who: "agent" as const, text: "早啊" }],
  signal,
  ...(audio === undefined ? {} : { audio }),
});
const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

/** A fake `fetch` that records its calls and answers with `reply`. */
const fakeFetch = (reply: (signal: AbortSignal) => Promise<Response>) => {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetcher = async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return reply(init.signal ?? new AbortController().signal);
  };
  return { fetcher, calls };
};

test("the question and the conversation are the measured texts, with the agent's name and without it (k-gate-1)", async () => {
  // Purpose: the numbers of the item hold for these words only, so they are written out here and not built.
  const not_to_assistant = "not said to the assistant: people talking to each other, a call, a lesson, a TV, or a scrap of talk";
  const named = {
    type: "choice",
    instructions: "A voice assistant named Luka stands on a desk in a home. Its microphone hears everything in the room: talk between people, phone calls, a TV, a language lesson. Decide if the last line was said to the assistant.",
    criteria: { to_assistant: "said to the assistant: its name, a request, a question for it, a greeting, or a reply to what it just said", not_to_assistant },
  };
  expect(addressedQuestion("Luka")).toEqual(named);
  expect(addressedQuestion()).toEqual({
    type: "choice",
    instructions: "A voice assistant stands on a desk in a home. Its microphone hears everything in the room: talk between people, phone calls, a TV, a language lesson. Decide if the last line was said to the assistant.",
    criteria: { to_assistant: "said to the assistant: a request, a question for it, a greeting, or a reply to what it just said", not_to_assistant },
  });
  expect(formatJudgeConversation(baseInput())).toBe("voice in the room: 嗨\nassistant: 早啊\nvoice in the room: 明天要带伞吗");
  const fake = fakeFetch(async () => ok({ answers: { addressed: { choice: "to_assistant", confidence: 0.9 } } }));
  await judgeWithGemini({ ...baseInput(), name: "Luka" }, { model: "google/gemini-decision-1", apiKey: KEY, fetch: fake.fetcher });
  expect(JSON.parse(fake.calls[0]!.init.body as string).questions).toEqual({ addressed: named });
});

test("text-only calls send string input, stripped model id, the addressed question only, and key in header only", async () => {
  const fake = fakeFetch(async () => ok({
    answers: {
      addressed: { choice: "to_assistant", confidence: 0.96 },
      tone: { choice: "happy", confidence: 0.99 },
    },
  }));
  const answer = await judgeWithGemini(baseInput(), {
    model: "google/gemini-decision-1",
    apiKey: KEY,
    fetch: fake.fetcher,
  });
  expect(answer).toMatchObject({ choice: "to_assistant", confidence: 0.96 });
  expect("tone" in answer).toBe(false);
  expect(fake.calls).toHaveLength(1);
  const { url, init } = fake.calls[0]!;
  expect(url).toBe(GEMINI_DECISIONS_URL);
  expect(url).not.toContain(KEY);
  expect(init.method).toBe("POST");
  expect(init.headers).toEqual({ "Content-Type": "application/json", "x-goog-api-key": KEY });
  expect(JSON.parse(init.body as string)).toEqual({
    model: "gemini-decision-1",
    input: "voice in the room: 嗨\nassistant: 早啊\nvoice in the room: 明天要带伞吗",
    questions: {
      addressed: addressedQuestion(),
    },
  });

  // An empty PCM buffer is treated identically to text-only.
  await judgeWithGemini(baseInput(new AbortController().signal, new Int16Array(0)), {
    model: "google/gemini-decision-1",
    apiKey: KEY,
    fetch: fake.fetcher,
  });
  expect(typeof JSON.parse(fake.calls[1]!.init.body as string).input).toBe("string");
  expect(JSON.parse(fake.calls[1]!.init.body as string).questions.tone).toBeUndefined();
});

test("audio + text calls send multimodal WAV input with the addressed and the tone question and return confident non-neutral tone", async () => {
  const pcm = new Int16Array([0, 1000, -1000, 32767, -32768]);
  const fake = fakeFetch(async () => ok({
    answers: {
      addressed: { choice: "not_to_assistant", confidence: 0.91 },
      tone: { choice: "frustrated", confidence: 0.88 },
    },
  }));
  const answer = await judgeWithGemini(baseInput(new AbortController().signal, pcm), {
    model: "google/gemini-decision-1",
    apiKey: KEY,
    fetch: fake.fetcher,
  });
  expect(answer).toMatchObject({
    choice: "not_to_assistant",
    confidence: 0.91,
    tone: { label: "frustrated", confidence: 0.88 },
  });
  const body = JSON.parse(fake.calls[0]!.init.body as string) as {
    model: string;
    input: [{ type: string; text: string }, { type: string; mime_type: string; data: string }];
    questions: { addressed: unknown; tone: { type: string; instructions: string; criteria: unknown } };
  };
  expect(body.model).toBe("gemini-decision-1");
  expect(body.input[0]).toEqual({ type: "text", text: "voice in the room: 嗨\nassistant: 早啊\nvoice in the room: 明天要带伞吗" });
  expect(body.input[1].type).toBe("audio");
  expect(body.input[1].mime_type).toBe("audio/wav");
  const wavBytes = Buffer.from(body.input[1].data, "base64");
  expect(wavBytes.subarray(0, 4).toString("ascii")).toBe("RIFF");
  expect(wavBytes.subarray(8, 16).toString("ascii")).toBe("WAVEfmt ");
  expect(wavBytes.subarray(36, 40).toString("ascii")).toBe("data");
  expect(wavBytes.readUInt32LE(40)).toBe(pcm.length * 2);
  expect(wavBytes.readInt16LE(44 + 2)).toBe(1000);
  expect(wavBytes.readInt16LE(44 + 6)).toBe(32767);
  expect(body.questions).toEqual({
    addressed: addressedQuestion(),
    tone: {
      type: "choice",
      instructions: "Classify the speaker's acoustic vocal tone and emotion from the audio alone. Report only vocal tone, not intent or addressee.",
      criteria: TONE_CRITERIA,
    },
  });
});

test("known tone labels (neutral and low confidence included) pass through unchanged; unknown or malformed tones are omitted while the addressed answer stands", async () => {
  const pcm = new Int16Array([10, 20, 30]);
  const keptCases = [
    { choice: "neutral", confidence: 0.3 },
    { choice: "tired", confidence: 0.12 },
    { choice: "whispered", confidence: 0.75 },
  ];
  for (const tone of keptCases) {
    const fake = fakeFetch(async () => ok({ answers: { addressed: { choice: "to_assistant", confidence: 0.92 }, tone } }));
    const answer = await judgeWithGemini(baseInput(new AbortController().signal, pcm), {
      model: "google/gemini-decision-1",
      apiKey: KEY,
      fetch: fake.fetcher,
    });
    expect(answer).toMatchObject({ choice: "to_assistant", confidence: 0.92, tone: { label: tone.choice, confidence: tone.confidence } });
  }
  const droppedCases = [
    { choice: "sarcastic", confidence: 0.95 },
    { choice: "toString", confidence: 0.95 },
    { choice: "happy" },
    null,
  ];
  for (const tone of droppedCases) {
    const fake = fakeFetch(async () => ok({ answers: { addressed: { choice: "to_assistant", confidence: 0.92 }, tone } }));
    const answer = await judgeWithGemini(baseInput(new AbortController().signal, pcm), {
      model: "google/gemini-decision-1",
      apiKey: KEY,
      fetch: fake.fetcher,
    });
    expect(answer).toMatchObject({ choice: "to_assistant", confidence: 0.92 });
    expect("tone" in answer).toBe(false);
  }
});

test("audio longer than 30 s is truncated to the trailing 30 s before WAV encoding", async () => {
  const maxSamples = 16_000 * 30;
  const leadSamples = 16_000 * 5;
  const pcm = new Int16Array(leadSamples + maxSamples);
  pcm.fill(111, 0, leadSamples);
  pcm.fill(222, leadSamples);
  pcm[pcm.length - 1] = 333;
  const fake = fakeFetch(async () => ok({ answers: { addressed: { choice: "to_assistant", confidence: 0.9 } } }));
  await judgeWithGemini(baseInput(new AbortController().signal, pcm), {
    model: "google/gemini-decision-1",
    apiKey: KEY,
    fetch: fake.fetcher,
  });
  const body = JSON.parse(fake.calls[0]!.init.body as string) as {
    input: [unknown, { data: string }];
  };
  const wavBytes = Buffer.from(body.input[1].data, "base64");
  expect(wavBytes.readUInt32LE(40)).toBe(maxSamples * 2);
  expect(wavBytes.readInt16LE(44)).toBe(222);
  expect(wavBytes.readInt16LE(44 + (maxSamples - 1) * 2)).toBe(333);
});

test("missing or empty apiKey returns no_endpoint without calling fetch", async () => {
  const fake = fakeFetch(async () => ok({}));
  expect(await judgeWithGemini(baseInput(), { model: "google/gemini-decision-1", fetch: fake.fetcher })).toEqual({
    error: JUDGE_NO_ENDPOINT,
    ms: 0,
  });
  expect(await judgeWithGemini(baseInput(), { model: "google/gemini-decision-1", apiKey: "", fetch: fake.fetcher })).toEqual({
    error: JUDGE_NO_ENDPOINT,
    ms: 0,
  });
  expect(fake.calls).toHaveLength(0);
});

test("non-200 status, malformed payloads, timeout and network errors return errors and redact the key", async () => {
  const status = fakeFetch(async () => new Response("down", { status: 503 }));
  expect(await judgeWithGemini(baseInput(), { model: "google/gemini-decision-1", apiKey: KEY, fetch: status.fetcher }))
    .toMatchObject({ error: "status 503" });

  for (const payload of [null, [], {}, { answers: {} }, { answers: { addressed: { choice: "to_assistant" } } }]) {
    const bad = fakeFetch(async () => ok(payload));
    expect(await judgeWithGemini(baseInput(), { model: "google/gemini-decision-1", apiKey: KEY, fetch: bad.fetcher }))
      .toMatchObject({ error: "no addressed answer" });
  }

  const badJson = fakeFetch(async () => new Response("not-json", { status: 200 }));
  const badJsonRes = await judgeWithGemini(baseInput(), { model: "google/gemini-decision-1", apiKey: KEY, fetch: badJson.fetcher });
  expect("error" in badJsonRes && badJsonRes.error.length > 0).toBe(true);

  // Like native fetch: aborting the request signal rejects with signal.reason, which is a TimeoutError on deadline.
  const waits = fakeFetch((signal) => new Promise<Response>((_resolve, reject) =>
    signal.addEventListener("abort", () => reject(signal.reason), { once: true })));
  expect(await judgeWithGemini(baseInput(), { model: "google/gemini-decision-1", apiKey: KEY, fetch: waits.fetcher }))
    .toMatchObject({ error: JUDGE_TIMEOUT });

  const leaky = fakeFetch(async () => { throw new Error(`request failed key=${KEY} ${"x".repeat(300)}`); });
  const failed = await judgeWithGemini(baseInput(), { model: "google/gemini-decision-1", apiKey: KEY, fetch: leaky.fetcher });
  expect("error" in failed && failed.error).toBeTruthy();
  expect(JSON.stringify(failed)).not.toContain(KEY);
  expect("error" in failed && failed.error.length).toBeLessThanOrEqual(200);
});
