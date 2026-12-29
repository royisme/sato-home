// Purpose: proves the one TTS seam's speech chain (k-tts-2) — the first step the config names, the
// fixed steps under it (omnivoice, ElevenLabs, Fish), the single stage line each skipped or failed
// step writes, and the rules that keep a started, an aborted or a last-step failure from falling
// back, and the first-chunk deadline that passes over a step with no audio (d-voiceflush-1) — and
// that one declaration per engine (k-speechv4-1) feeds both the card line and the tag removal, so
// they cannot disagree. Fakes only: no network and no model.
import { expect, test } from "bun:test";
import { createModelChoice, voicePairId } from "../agent/model-choice";
import { config } from "../config";
import { saveConfig } from "../config/store";
import { VOICE_PAIRS } from "../config/model-lists";
import { defaultConfig } from "../config/schema";
import { LITE } from "../../test/model-fixture";
import type { LiveSocket } from "./stt";
import { createTts, createTtsStream, speechCardLine, SPEECH_ENGINES, voicedText, type TtsOptions } from "./tts-provider";
import { ELEVENLABS_VOICE_ID, elevenLabsUrl } from "./tts-elevenlabs";
import { FISH_REFERENCE_ID, FISH_URL } from "./tts";

/** The omnivoice address the older tests give: a reserved `.test` name (k-omnivoice-url-1). */
const OMNIVOICE_URL = "https://omnivoice.example.test/v1/tts";

/** A fetch that records its calls and answers with two bytes of PCM. */
const recorder = () => {
  const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: String(init?.body),
    });
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2]));
          controller.close();
        },
      }),
    );
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
};

/**
 * Run a test with the speech synthesis provider the /model Voice layer writes, and put the old
 * one back afterwards: the config is a process-wide object.
 */
const withProvider = async (
  provider: string,
  model: string,
  run: () => Promise<void>,
): Promise<void> => {
  const before = { ...config.providers.tts };
  try {
    saveConfig({ voice: { tts: { provider, model } } });
    await run();
  } finally {
    saveConfig({ voice: { tts: before } });
  }
};

const speak = async (tts: ReturnType<typeof createTts>) => {
  const chunks: Uint8Array[] = [];
  for await (const chunk of tts("hello", new AbortController().signal)) chunks.push(chunk);
  return chunks;
};

test("the Fish provider speaks through Fish, with its own key and voice", async () => {
  await withProvider("fish", "s2.1-pro-free", async () => {
    const { calls, fetchImpl } = recorder();
    const tts = createTts({ fishApiKey: "fish-key", fishVoiceId: "fish-voice", fetchImpl });

    expect((await speak(tts)).map((chunk) => [...chunk])).toEqual([[1, 2]]);
    expect(calls[0]?.url).toBe("https://api.fish.audio/v1/tts");
    expect(calls[0]?.headers.Authorization).toBe("Bearer fish-key");
    expect(JSON.parse(calls[0]?.body ?? "{}")).toEqual({
      text: "hello",
      format: "pcm",
      sample_rate: 16000,
      reference_id: "fish-voice",
    });
  });
});

test("the ElevenLabs provider speaks through ElevenLabs, with the config's model", async () => {
  await withProvider("elevenlabs", "eleven_flash_v2_5", async () => {
    const { calls, fetchImpl } = recorder();
    const tts = createTts({
      fishApiKey: "fish-key",
      elevenLabsApiKey: "eleven-key",
      elevenLabsVoiceId: "eleven-voice",
      fetchImpl,
    });

    expect((await speak(tts)).map((chunk) => [...chunk])).toEqual([[1, 2]]);
    expect(calls[0]?.url).toBe(
      "https://api.elevenlabs.io/v1/text-to-speech/eleven-voice/stream?output_format=pcm_16000",
    );
    expect(calls[0]?.headers["xi-api-key"]).toBe("eleven-key");
    expect(JSON.parse(calls[0]?.body ?? "{}")).toEqual({ text: "hello", model_id: "eleven_flash_v2_5", language_code: "en" });
  });
});

test("a provider switch that leaves the Fish model in the config speaks with the ElevenLabs default (s-model-1)", async () => {
  // Switching only the provider would send s2.1-pro-free to ElevenLabs and take a 400.
  await withProvider("elevenlabs", "s2.1-pro-free", async () => {
    const { calls, fetchImpl } = recorder();
    const tts = createTts({ fishApiKey: "fish-key", elevenLabsApiKey: "eleven-key", fetchImpl });

    expect((await speak(tts)).map((chunk) => [...chunk])).toEqual([[1, 2]]);
    expect(JSON.parse(calls[0]?.body ?? "{}")).toEqual({ text: "hello", model_id: "eleven_flash_v2_5", language_code: "en" });
  });
});

test("the provider is read per reply: a /model switch between two replies changes the next one", async () => {
  const before = { stt: { ...config.providers.stt }, tts: { ...config.providers.tts } };
  const { calls, fetchImpl } = recorder();
  const tts = createTts({ fishApiKey: "fish-key", elevenLabsApiKey: "eleven-key", fetchImpl });
  // The real /model holder over the real save, so the switch takes the path the picker takes.
  const choice = createModelChoice({
    controller: { choices: [LITE], active: LITE },
    task: { kind: "pi", allowlist: [], current: "magpie/group/deepseek-flash" },
    voice: { pairs: VOICE_PAIRS, active: VOICE_PAIRS[0]! },
    elevenLabsAvailable: true,
    minds: { read: () => ({ mouth: LITE, mouthEnabled: true }), known: () => true },
    roles: defaultConfig().roles,
    save: (patch) => saveConfig(patch),
  });
  try {
    saveConfig({ voice: { tts: VOICE_PAIRS[0]!.tts } });
    await speak(tts);
    expect(choice.switchVoice(voicePairId(VOICE_PAIRS[1]!))).toBe("switched");
    // The switch is already visible in the config: no restart, the next reply picks it up.
    expect(config.providers.tts.provider).toBe("elevenlabs");
    await speak(tts);
  } finally {
    saveConfig({ voice: before });
  }

  expect(calls.map((call) => call.url)).toEqual([
    "https://api.fish.audio/v1/tts",
    "https://api.elevenlabs.io/v1/text-to-speech/Ygwl52FwQh1BYfOMzzPl/stream?output_format=pcm_16000",
  ]);
});

/** A fetch that answers each call with the next response thunk, recording every call. */
const answering = (responses: (() => Response)[]) => {
  const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: String(init?.body),
    });
    const answer = responses[calls.length - 1];
    if (answer === undefined) throw new Error("no answer left");
    return answer();
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
};

/** The answer a working TTS call gives: a stream that yields two bytes of PCM. */
const pcm = () =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2]));
        controller.close();
      },
    }),
  );

/** The stage lines the fallback writes. */
const stages = () => {
  const lines: { stage: string; fields: Record<string, unknown> }[] = [];
  return {
    lines,
    onStage: (stage: string, fields?: Record<string, unknown>) => lines.push({ stage, fields: fields ?? {} }),
  };
};

test("a provider without its key is skipped and its line names the missing key, never a value (k-tts-2)", async () => {
  // The config names omnivoice and no omnivoice or ElevenLabs key is set: both are skipped, so a
  // step's reason names the env key and never the value of one that is set.
  await withProvider("omnivoice", "omnivoice", async () => {
    const { calls, fetchImpl } = recorder();
    const { lines, onStage } = stages();
    const tts = createTts({ fishApiKey: "fish-key", onStage, fetchImpl });

    expect((await speak(tts)).map((chunk) => [...chunk])).toEqual([[1, 2]]);
    expect(calls.map((call) => call.url)).toEqual(["https://api.fish.audio/v1/tts"]);
    expect(lines).toEqual([
      { stage: "tts_fallback", fields: { from: "omnivoice", to: "elevenlabs", reason: "OMNIVOICE_API_KEY is not set" } },
      { stage: "tts_fallback", fields: { from: "elevenlabs", to: "fish", reason: "ELEVENLABS_API_KEY is not set" } },
    ]);
    expect(JSON.stringify(lines).includes("fish-key")).toBe(false);
  });
});

test("omnivoice speaks a sentence with the Fish body and the omnivoice key (k-tts-1)", async () => {
  await withProvider("omnivoice", "omnivoice", async () => {
    const { calls, fetchImpl } = recorder();
    const tts = createTts({ fishApiKey: "fish-key", omnivoiceApiKey: "omnivoice-key", omnivoiceUrl: OMNIVOICE_URL, fetchImpl });

    expect((await speak(tts)).map((chunk) => [...chunk])).toEqual([[1, 2]]);
    expect(calls.length).toBe(1);
    expect(calls[0]?.url).toBe(OMNIVOICE_URL);
    expect(calls[0]?.headers.Authorization).toBe("Bearer omnivoice-key");
    expect(calls[0]?.headers.model).toBe("omnivoice");
    expect(JSON.parse(calls[0]?.body ?? "{}")).toEqual({
      text: "hello",
      format: "pcm",
      sample_rate: 16000,
      reference_id: FISH_REFERENCE_ID,
    });
  });
});

test("a sentence omnivoice cannot start (503, 423, 429, fetch error, no key) is spoken by ElevenLabs with one tts_fallback line from omnivoice to elevenlabs (k-tts-2)", async () => {
  await withProvider("omnivoice", "omnivoice", async () => {
    const cases: { name: string; reason: string; responses: (() => Response)[]; omnivoiceApiKey?: string }[] = [
      ...[503, 423, 429].map((status) => ({
        name: `status ${status}`,
        reason: `HTTP ${status}`,
        responses: [() => new Response("starting", { status }), pcm],
        omnivoiceApiKey: "omnivoice-key",
      })),
      {
        name: "fetch error",
        reason: "network error",
        responses: [
          () => {
            throw new Error("connection refused");
          },
          pcm,
        ],
        omnivoiceApiKey: "omnivoice-key",
      },
      { name: "no key", reason: "OMNIVOICE_API_KEY is not set", responses: [pcm] },
    ];
    for (const testCase of cases) {
      const { calls, fetchImpl } = answering(testCase.responses);
      const { lines, onStage } = stages();
      const tts = createTts({
        fishApiKey: "fish-key",
        elevenLabsApiKey: "eleven-key",
        omnivoiceUrl: OMNIVOICE_URL,
        ...(testCase.omnivoiceApiKey === undefined ? {} : { omnivoiceApiKey: testCase.omnivoiceApiKey }),
        onStage,
        fetchImpl,
      });

      expect((await speak(tts)).map((chunk) => [...chunk]), testCase.name).toEqual([[1, 2]]);
      // The next step is ElevenLabs, with its own key; the config still carries the omnivoice id,
      // so its own guard speaks with the ElevenLabs default (s-model-1).
      expect(calls[calls.length - 1]?.url, testCase.name).toBe(elevenLabsUrl(ELEVENLABS_VOICE_ID));
      expect(calls[calls.length - 1]?.headers["xi-api-key"], testCase.name).toBe("eleven-key");
      expect(JSON.parse(calls[calls.length - 1]?.body ?? "{}"), testCase.name).toEqual({
        text: "hello",
        model_id: "eleven_flash_v2_5",
        language_code: "en",
      });
      expect(lines, testCase.name).toEqual([
        { stage: "tts_fallback", fields: { from: "omnivoice", to: "elevenlabs", reason: testCase.reason } },
      ]);
      expect(JSON.stringify(lines).includes("omnivoice-key"), testCase.name).toBe(false);
    }
  });
});

test("when omnivoice and ElevenLabs both fail before a chunk, Fish speaks with the first pair's model, and each step has its line (k-tts-2)", async () => {
  await withProvider("omnivoice", "omnivoice", async () => {
    const { calls, fetchImpl } = answering([
      () => new Response("starting", { status: 423 }),
      () => new Response("quota", { status: 429 }),
      pcm,
    ]);
    const { lines, onStage } = stages();
    const tts = createTts({
      fishApiKey: "fish-key",
      elevenLabsApiKey: "eleven-key",
      omnivoiceApiKey: "omnivoice-key",
      omnivoiceUrl: OMNIVOICE_URL,
      onStage,
      fetchImpl,
    });

    expect((await speak(tts)).map((chunk) => [...chunk])).toEqual([[1, 2]]);
    expect(calls.map((call) => call.url)).toEqual([OMNIVOICE_URL, elevenLabsUrl(ELEVENLABS_VOICE_ID), "https://api.fish.audio/v1/tts"]);
    expect(calls[2]?.headers.Authorization).toBe("Bearer fish-key");
    // Never `model: omnivoice`: the first pair's free Fish model speaks instead.
    expect(calls[2]?.headers.model).toBe(VOICE_PAIRS[0]!.tts.model);
    expect(lines).toEqual([
      { stage: "tts_fallback", fields: { from: "omnivoice", to: "elevenlabs", reason: "HTTP 423" } },
      { stage: "tts_fallback", fields: { from: "elevenlabs", to: "fish", reason: "HTTP 429" } },
    ]);
  });
});

test("the config picks the first choice: elevenlabs falls back to Fish only, and fish has no fallback (k-tts-2)", async () => {
  // ElevenLabs first: omnivoice is never tried, Fish speaks when ElevenLabs cannot start.
  await withProvider("elevenlabs", "eleven_flash_v2_5", async () => {
    const { calls, fetchImpl } = answering([() => new Response("quota", { status: 429 }), pcm]);
    const { lines, onStage } = stages();
    const tts = createTts({
      fishApiKey: "fish-key",
      elevenLabsApiKey: "eleven-key",
      omnivoiceApiKey: "omnivoice-key",
      omnivoiceUrl: OMNIVOICE_URL,
      onStage,
      fetchImpl,
    });

    expect((await speak(tts)).map((chunk) => [...chunk])).toEqual([[1, 2]]);
    expect(calls.map((call) => call.url)).toEqual([elevenLabsUrl(ELEVENLABS_VOICE_ID), "https://api.fish.audio/v1/tts"]);
    expect(lines).toEqual([
      { stage: "tts_fallback", fields: { from: "elevenlabs", to: "fish", reason: "HTTP 429" } },
    ]);
  });
  // Fish first: the last step of the chain, so its failure is its own and no line is written.
  await withProvider("fish", "s2.1-pro-free", async () => {
    const { calls, fetchImpl } = answering([() => new Response("no voice", { status: 500 })]);
    const { lines, onStage } = stages();
    const tts = createTts({
      fishApiKey: "fish-key",
      elevenLabsApiKey: "eleven-key",
      omnivoiceApiKey: "omnivoice-key",
      omnivoiceUrl: OMNIVOICE_URL,
      onStage,
      fetchImpl,
    });

    await expect(speak(tts)).rejects.toThrow("fish tts failed: 500 no voice");
    expect(calls.map((call) => call.url)).toEqual(["https://api.fish.audio/v1/tts"]);
    expect(lines).toEqual([]);
  });
});

test("when every step fails, the last step's error is thrown (k-tts-2)", async () => {
  await withProvider("omnivoice", "omnivoice", async () => {
    const { fetchImpl } = answering([
      () => new Response("starting", { status: 503 }),
      () => new Response("quota", { status: 429 }),
      () => new Response("boom", { status: 500 }),
    ]);
    const { lines, onStage } = stages();
    const tts = createTts({
      fishApiKey: "fish-key",
      elevenLabsApiKey: "eleven-key",
      omnivoiceApiKey: "omnivoice-key",
      omnivoiceUrl: OMNIVOICE_URL,
      onStage,
      fetchImpl,
    });

    await expect(speak(tts)).rejects.toThrow("fish tts failed: 500 boom");
    // The two steps above Fish wrote their line; the last step has nowhere left to fall.
    expect(lines).toEqual([
      { stage: "tts_fallback", fields: { from: "omnivoice", to: "elevenlabs", reason: "HTTP 503" } },
      { stage: "tts_fallback", fields: { from: "elevenlabs", to: "fish", reason: "HTTP 429" } },
    ]);
  });
});

test("a failure after ElevenLabs' first chunk is not passed to Fish, and an aborted sentence never falls back (k-tts-2)", async () => {
  await withProvider("elevenlabs", "eleven_flash_v2_5", async () => {
    const { calls, fetchImpl } = answering([
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array([1, 2]));
              // A tick later, so the first chunk is read before the stream breaks.
              setTimeout(() => controller.error(new Error("mid-stream")), 0);
            },
          }),
        ),
    ]);
    const { lines, onStage } = stages();
    const tts = createTts({ fishApiKey: "fish-key", elevenLabsApiKey: "eleven-key", onStage, fetchImpl });

    await expect(speak(tts)).rejects.toThrow("mid-stream");
    expect(calls.length).toBe(1); // no Fish request: the sentence is ElevenLabs' once it spoke
    expect(lines).toEqual([]);
  });
  // An aborted sentence is the owner's stop, not a failure: no step under ElevenLabs speaks it.
  await withProvider("elevenlabs", "eleven_flash_v2_5", async () => {
    const calls: { url: string }[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input) });
      if (init?.signal?.aborted) throw new Error("This operation was aborted");
      return pcm();
    }) as unknown as typeof fetch;
    const { lines, onStage } = stages();
    const tts = createTts({ fishApiKey: "fish-key", elevenLabsApiKey: "eleven-key", onStage, fetchImpl });
    const controller = new AbortController();
    controller.abort();

    await expect(
      (async () => {
        for await (const chunk of tts("hello", controller.signal)) void chunk;
      })(),
    ).rejects.toThrow("aborted");
    expect(calls.length).toBe(1);
    expect(lines).toEqual([]);
  });
});

test("a failure after omnivoice's first chunk is not retried by Fish (k-tts-1)", async () => {
  await withProvider("omnivoice", "omnivoice", async () => {
    const { calls, fetchImpl } = answering([
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array([1, 2]));
              // A tick later, so the first chunk is read before the stream breaks.
              setTimeout(() => controller.error(new Error("mid-stream")), 0);
            },
          }),
        ),
    ]);
    const { lines, onStage } = stages();
    const tts = createTts({ fishApiKey: "fish-key", omnivoiceApiKey: "omnivoice-key", omnivoiceUrl: OMNIVOICE_URL, onStage, fetchImpl });

    const spoken: Uint8Array[] = [];
    let failure: unknown;
    try {
      for await (const chunk of tts("hello", new AbortController().signal)) spoken.push(chunk);
    } catch (error) {
      failure = error;
    }

    expect((failure as Error).message).toContain("mid-stream");
    expect(spoken.map((chunk) => [...chunk])).toEqual([[1, 2]]);
    expect(calls.length).toBe(1); // no second request: the reply fails as today
    expect(lines).toEqual([]);
  });
});

test("an aborted sentence never falls back (k-tts-1)", async () => {
  await withProvider("omnivoice", "omnivoice", async () => {
    const calls: { url: string }[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input) });
      if (init?.signal?.aborted) throw new Error("This operation was aborted");
      return pcm();
    }) as unknown as typeof fetch;
    const { lines, onStage } = stages();
    const tts = createTts({ fishApiKey: "fish-key", omnivoiceApiKey: "omnivoice-key", omnivoiceUrl: OMNIVOICE_URL, onStage, fetchImpl });
    const controller = new AbortController();
    controller.abort();

    let failure: unknown;
    try {
      for await (const chunk of tts("hello", controller.signal)) void chunk;
    } catch (error) {
      failure = error;
    }

    expect((failure as Error).message).toContain("aborted");
    expect(calls.length).toBe(1); // Fish never speaks a sentence the owner stopped
    expect(lines).toEqual([]);
  });
});

/**
 * An answer that sends each `[afterMs, bytes]` chunk on time and then ends; the request's signal
 * errors the body as fetch does, so a deadline left running would break it.
 */
const timed = (signal: AbortSignal, chunks: [number, number[]][]) =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        const timers = chunks.map(([afterMs, bytes], index) =>
          setTimeout(() => {
            controller.enqueue(new Uint8Array(bytes));
            if (index === chunks.length - 1) controller.close();
          }, afterMs),
        );
        signal.addEventListener("abort", () => {
          for (const timer of timers) clearTimeout(timer);
          controller.error(signal.reason);
        }, { once: true });
      },
    }),
  );

/** Every chunk one sentence yields, with a deadline when given. */
const speakWith = async (tts: ReturnType<typeof createTts>, signal: AbortSignal, firstChunkMs?: number) => {
  const chunks: number[][] = [];
  for await (const chunk of tts("hello", signal, firstChunkMs)) chunks.push([...chunk]);
  return chunks;
};

test("a first step that sends no audio before the deadline is passed over, and its own signal aborts, not the caller's (d-voiceflush-1)", async () => {
  // Purpose: proves omnivoice that neither fails nor speaks within `firstChunkMs` yields to ElevenLabs with one line.
  await withProvider("omnivoice", "omnivoice", async () => {
    const signals: AbortSignal[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const signal = init!.signal!;
      signals.push(signal);
      if (String(input) !== OMNIVOICE_URL) return timed(signal, [[0, [3, 4]]]);
      // omnivoice answers only when its request is aborted, and then rejects as fetch does.
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }) as unknown as typeof fetch;
    const { lines, onStage } = stages();
    const tts = createTts({ fishApiKey: "fish-key", omnivoiceApiKey: "omnivoice-key", omnivoiceUrl: OMNIVOICE_URL, elevenLabsApiKey: "eleven-key", onStage, fetchImpl });
    const caller = new AbortController();

    expect(await speakWith(tts, caller.signal, 50)).toEqual([[3, 4]]);
    expect(lines).toEqual([
      { stage: "tts_fallback", fields: { from: "omnivoice", to: "elevenlabs", reason: "no audio in 50 ms" } },
    ]);
    expect(signals[0]!.aborted).toBe(true);
    expect(caller.signal.aborted).toBe(false);
  });
});

test("a step whose first chunk beats the deadline keeps its sentence, however late its next chunk (d-voiceflush-1)", async () => {
  // Purpose: proves the deadline is cleared at the first chunk.
  await withProvider("omnivoice", "omnivoice", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      urls.push(String(input));
      return timed(init!.signal!, [[0, [1, 2]], [80, [5, 6]]]);
    }) as unknown as typeof fetch;
    const { lines, onStage } = stages();
    const tts = createTts({ fishApiKey: "fish-key", omnivoiceApiKey: "omnivoice-key", omnivoiceUrl: OMNIVOICE_URL, elevenLabsApiKey: "eleven-key", onStage, fetchImpl });

    expect(await speakWith(tts, new AbortController().signal, 30)).toEqual([[1, 2], [5, 6]]);
    expect(urls).toEqual([OMNIVOICE_URL]);
    expect(lines).toEqual([]);
  });
});

test("with no deadline a slow first chunk is waited for, as before (d-voiceflush-1)", async () => {
  // Purpose: proves a caller that gives no `firstChunkMs` (Telegram voice notes, the old page loop) keeps today's behaviour.
  await withProvider("omnivoice", "omnivoice", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      urls.push(String(input));
      return timed(init!.signal!, [[80, [1, 2]]]);
    }) as unknown as typeof fetch;
    const { lines, onStage } = stages();
    const tts = createTts({ fishApiKey: "fish-key", omnivoiceApiKey: "omnivoice-key", omnivoiceUrl: OMNIVOICE_URL, elevenLabsApiKey: "eleven-key", onStage, fetchImpl });

    expect(await speakWith(tts, new AbortController().signal)).toEqual([[1, 2]]);
    expect(urls).toEqual([OMNIVOICE_URL]);
    expect(lines).toEqual([]);
  });
});

test("the last step has no deadline (d-voiceflush-1)", async () => {
  // Purpose: proves Fish, the end of the chain, is never passed over: LiveKit's own timer covers it.
  await withProvider("fish", "s2.1-pro-free", async () => {
    const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) =>
      timed(init!.signal!, [[80, [7, 8]]])) as unknown as typeof fetch;
    const { lines, onStage } = stages();
    const tts = createTts({ fishApiKey: "fish-key", onStage, fetchImpl });

    expect(await speakWith(tts, new AbortController().signal, 20)).toEqual([[7, 8]]);
    expect(lines).toEqual([]);
  });
});

test("a tag reaches only an engine that voices it (k-voicetag-1)", () => {
  // Purpose: proves `voicedText` keeps a tag for the step that voices it and removes it for the others.
  expect(voicedText("omnivoice", "[laughter] 你真行。")).toBe("[laughter] 你真行。");
  expect(voicedText("omnivoice", "[happy] 你好，[sigh] 算了。")).toBe("你好，[sigh] 算了。");
  expect(voicedText("omnivoice", "[Laughter] 好。")).toBe("好。");
  expect(voicedText("omnivoice", "[笑] 好的。")).toBe("好的。");
  expect(voicedText("elevenlabs", "[laughter] 你真行。")).toBe("你真行。");
  expect(voicedText("elevenlabs", "[sigh]")).toBe("");
  expect(voicedText("elevenlabs", "第[1]条，a[0]。")).toBe("第[1]条，a[0]。");
  expect(voicedText("fish", "[happy] 你好。")).toBe("[happy] 你好。");
});

test("a sentence that falls back loses the tags the next engine does not voice (k-voicetag-1)", async () => {
  // Purpose: proves omnivoice gets the sentence as written and the ElevenLabs step under it gets no tag.
  await withProvider("omnivoice", "omnivoice", async () => {
    const { calls, fetchImpl } = answering([() => new Response("starting", { status: 503 }), pcm]);
    const tts = createTts({ fishApiKey: "fish-key", omnivoiceApiKey: "omnivoice-key", omnivoiceUrl: OMNIVOICE_URL, elevenLabsApiKey: "eleven-key", fetchImpl });

    const chunks: Uint8Array[] = [];
    for await (const chunk of tts("[laughter] 你真行。", new AbortController().signal)) chunks.push(chunk);

    expect(chunks.map((chunk) => [...chunk])).toEqual([[1, 2]]);
    expect(calls.map((call) => call.url)).toEqual([OMNIVOICE_URL, elevenLabsUrl(ELEVENLABS_VOICE_ID)]);
    expect(JSON.parse(calls[0]?.body ?? "{}").text).toBe("[laughter] 你真行。");
    expect(JSON.parse(calls[1]?.body ?? "{}").text).toBe("你真行。");
  });
});

test("a sentence of tags the engine does not voice is not sent (k-voicetag-1)", async () => {
  // Purpose: proves a sentence that is only tags the step does not voice makes no request, no chunk and no fallback line.
  await withProvider("elevenlabs", "eleven_flash_v2_5", async () => {
    const { calls, fetchImpl } = recorder();
    const { lines, onStage } = stages();
    const tts = createTts({ fishApiKey: "fish-key", elevenLabsApiKey: "eleven-key", onStage, fetchImpl });

    const chunks: Uint8Array[] = [];
    for await (const chunk of tts("[sigh]", new AbortController().signal)) chunks.push(chunk);

    expect(calls).toEqual([]);
    expect(chunks).toEqual([]);
    expect(lines).toEqual([]);
  });
});

test("the card line names exactly the tags the chain keeps (K5) (k-voicetag-1)", () => {
  // Purpose: proves the card sentence and the removal read the one declaration per engine, so they cannot disagree.
  expect(speechCardLine("omnivoice")).toBe(
    "Speech: omnivoice voices your spoken words. It voices these tags, written inline in a sentence, as sounds: [laughter], [sigh], [confirmation-en], [question-en], [question-ah], [question-oh], [question-ei], [question-yi], [surprise-ah], [surprise-oh], [surprise-wa], [surprise-yo], [dissatisfaction-hnn]. The host removes any other tag in square brackets before the sentence is voiced. When omnivoice cannot start a sentence, elevenlabs, then fish voices it, and the host removes the tags that engine does not voice.",
  );
  expect(speechCardLine("elevenlabs")).toBe(
    "Speech: elevenlabs voices your spoken words. It voices no tag: the host removes a tag in square brackets before the sentence is voiced. When elevenlabs cannot start a sentence, fish voices it, and the host removes the tags that engine does not voice.",
  );
  expect(speechCardLine("fish")).toBe(
    "Speech: fish voices your spoken words. It voices a cue in square brackets, written in English inside a sentence, as a tone or a sound, for example [happy], [whispering] or [laughing]; it has no fixed list of cues.",
  );
  // Every declaration with a list (k-speechv4-1): the line's own square brackets are exactly the
  // entry's tags — none for `[]`, whose generated sentence names no tag — and `voicedText` keeps
  // each of them. With no model given, elevenlabs resolves to the config's default (no-tag) entry.
  for (const engine of SPEECH_ENGINES) {
    const tags = engine.voices;
    if (typeof tags === "string") continue;
    const named = speechCardLine(engine.step).match(/\[[^\]]+\]/g) ?? [];
    expect([...named]).toEqual([...tags]);
    for (const tag of tags) expect(voicedText(engine.step, `${tag} 好。`).startsWith(tag)).toBe(true);
  }
});

test("ElevenLabs v3/v4 keeps inline audio tags in requests and on the card, while v2.5 strips them", async () => {
  expect(voicedText("elevenlabs", "[laughing] 你好。", "eleven_v4_turbo")).toBe("[laughing] 你好。");
  expect(voicedText("elevenlabs", "[laughing] 你好。", "eleven_v3")).toBe("[laughing] 你好。");
  expect(voicedText("elevenlabs", "[laughing] 你好。", "eleven_flash_v2_5")).toBe("你好。");

  expect(speechCardLine("elevenlabs", "eleven_v4_turbo")).toBe(
    "Speech: elevenlabs voices your spoken words. It voices a short instruction in square brackets at the point in a sentence where the delivery changes; one pair of brackets may hold several instructions separated by commas, for example [whispering, playful]; it has no fixed list of them. When elevenlabs cannot start a sentence, fish voices it, and the host removes the tags that engine does not voice.",
  );
  expect(speechCardLine("elevenlabs", "eleven_v4")).toBe(
    "Speech: elevenlabs voices your spoken words. It voices a short instruction in square brackets at the point in a sentence where the delivery changes; one pair of brackets may hold several instructions separated by commas, for example [whispering, playful]; it has no fixed list of them. An ellipsis adds a pause, and IPA written between forward slashes is spoken as that pronunciation. When elevenlabs cannot start a sentence, fish voices it, and the host removes the tags that engine does not voice.",
  );
  expect(speechCardLine("elevenlabs", "eleven_v3")).toBe(
    "Speech: elevenlabs voices your spoken words. It voices a cue in square brackets, written in English inside a sentence, as a tone or a sound, for example [happy], [whispering] or [laughing]; it has no fixed list of cues. When elevenlabs cannot start a sentence, fish voices it, and the host removes the tags that engine does not voice.",
  );
  expect(speechCardLine("elevenlabs", "eleven_flash_v2_5")).toBe(
    "Speech: elevenlabs voices your spoken words. It voices no tag: the host removes a tag in square brackets before the sentence is voiced. When elevenlabs cannot start a sentence, fish voices it, and the host removes the tags that engine does not voice.",
  );

  await withProvider("elevenlabs", "eleven_v4_turbo", async () => {
    const { calls, fetchImpl } = recorder();
    const tts = createTts({ fishApiKey: "fish-key", elevenLabsApiKey: "eleven-key", fetchImpl });
    const chunks: Uint8Array[] = [];
    for await (const chunk of tts("[laughing] hello", new AbortController().signal)) chunks.push(chunk);
    expect(chunks.map((chunk) => [...chunk])).toEqual([[1, 2]]);
    expect(JSON.parse(calls[0]?.body ?? "{}")).toEqual({
      text: "[laughing] hello",
      model_id: "eleven_v4_turbo",
      language_code: "en",
    });
  });
});

test("comma-containing v4 direction tags are stripped on fallback engines while numeric brackets stay untouched", () => {
  const prompt = "[Low, steady voice, restrained urgency] Keep the lantern covered.";
  expect(voicedText("elevenlabs", prompt, "eleven_v4")).toBe(prompt);
  expect(voicedText("elevenlabs", prompt, "eleven_flash_v2_5")).toBe("Keep the lantern covered.");
  expect(voicedText("omnivoice", prompt)).toBe("Keep the lantern covered.");
  expect(voicedText("omnivoice", "第[1, 2]条。")).toBe("第[1, 2]条。");
});

test("a comma cue of v4's form reaches only an engine that voices every cue (k-speechv4-1)", () => {
  // Purpose: proves the v4, Turbo and Fish declarations keep a several-instruction cue in one pair
  // of brackets, and the list and no-tag declarations remove it.
  const text = "[slow, clear] Take it slowly.";
  expect(voicedText("elevenlabs", text, "eleven_v4_turbo")).toBe(text);
  expect(voicedText("elevenlabs", text, "eleven_v4")).toBe(text);
  expect(voicedText("fish", text)).toBe(text);
  expect(voicedText("elevenlabs", text, "eleven_flash_v2_5")).toBe("Take it slowly.");
  expect(voicedText("omnivoice", text)).toBe("Take it slowly.");
});

test("createTtsStream streams ElevenLabs over WebSocket and falls back to Fish with full replayed text before the first chunk (k-voicestream-1)", async () => {
  await withProvider("elevenlabs", "eleven_v4_turbo", async () => {
    // 1. Healthy ElevenLabs WebSocket path
    const openOk = (_url: string, _headers: Record<string, string>): LiveSocket => {
      const socket: LiveSocket = {
        readyState: 1,
        send(raw: string) {
          const parsed = JSON.parse(raw) as { close_socket?: boolean };
          if (parsed.close_socket) {
            socket.onmessage?.({ data: JSON.stringify({ audio: Buffer.from([5, 6]).toString("base64") }) });
            socket.onmessage?.({ data: JSON.stringify({ is_final: true }) });
          }
        },
        close() { socket.readyState = 3; },
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
      };
      queueMicrotask(() => socket.onopen?.());
      return socket;
    };
    const streamOk = createTtsStream({
      fishApiKey: "fish-key",
      elevenLabsApiKey: "eleven-key",
      openSocket: openOk,
      fetchImpl: (async () => new Response("unused")) as unknown as typeof fetch,
    });
    const okChunks: number[][] = [];
    for await (const pcm of streamOk((async function* () { yield "[whispers] hi"; })(), new AbortController().signal, 200)) {
      okChunks.push([...pcm]);
    }
    expect(okChunks).toEqual([[5, 6]]);

    // 2. Failing WebSocket before first chunk: falls back to Fish with replayed + remaining text
    const fishBodies: string[] = [];
    const { lines, onStage } = stages();
    const openFail = (): LiveSocket => {
      const socket: LiveSocket = {
        readyState: 0,
        send() {},
        close() { socket.readyState = 3; },
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
      };
      queueMicrotask(() => socket.onerror?.());
      return socket;
    };
    const fishFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      fishBodies.push(String(init?.body));
      return pcm();
    }) as unknown as typeof fetch;
    const streamFb = createTtsStream({
      fishApiKey: "fish-key",
      elevenLabsApiKey: "eleven-key",
      openSocket: openFail,
      onStage,
      fetchImpl: fishFetch,
    });
    const fbChunks: number[][] = [];
    for await (const piece of streamFb((async function* () { yield "Hello. "; yield "World."; })(), new AbortController().signal, 200)) {
      fbChunks.push([...piece]);
    }
    expect(fbChunks).toEqual([[1, 2], [1, 2]]);
    expect(fishBodies.map((raw) => JSON.parse(raw).text)).toEqual(["Hello.", "World."]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ stage: "tts_fallback", fields: { from: "elevenlabs", to: "fish" } });
  });
});

test("createTtsStream starts firstChunkMs after first text chunk and falls back on timeout without losing pending chunks", async () => {
  await withProvider("elevenlabs", "eleven_v4_turbo", async () => {
    // 1. Slow first text chunk (60ms) exceeding firstChunkMs (30ms) must not trigger false timeout.
    const openHealthySlowStart = (): LiveSocket => {
      const socket: LiveSocket = {
        readyState: 1,
        send(raw: string) {
          const parsed = JSON.parse(raw) as { inputs?: { text: string }[] };
          if (parsed.inputs && parsed.inputs.length > 0) {
            setTimeout(() => {
              socket.onmessage?.({ data: JSON.stringify({ audio: Buffer.from([7, 8]).toString("base64") }) });
              socket.onmessage?.({ data: JSON.stringify({ is_final: true }) });
            }, 5);
          }
        },
        close() { socket.readyState = 3; },
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
      };
      queueMicrotask(() => socket.onopen?.());
      return socket;
    };
    const streamSlowText = createTtsStream({
      fishApiKey: "fish-key",
      elevenLabsApiKey: "eleven-key",
      openSocket: openHealthySlowStart,
      fetchImpl: (async () => new Response("unused")) as unknown as typeof fetch,
    });
    const slowChunks: number[][] = [];
    for await (const piece of streamSlowText(
      (async function* () {
        await new Promise((resolve) => setTimeout(resolve, 60));
        yield "Hello.";
      })(),
      new AbortController().signal,
      30,
    )) {
      slowChunks.push([...piece]);
    }
    expect(slowChunks).toEqual([[7, 8]]);

    // 2. Socket stays silent after first text chunk past firstChunkMs (25ms) while second chunk is pending (55ms):
    // must time out, fall back to Fish with exact reason, and replay both chunks without dropping the pending one.
    const fishBodies: string[] = [];
    const { lines, onStage } = stages();
    const openSilent = (): LiveSocket => {
      const socket: LiveSocket = {
        readyState: 1,
        send() {},
        close() { socket.readyState = 3; },
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
      };
      queueMicrotask(() => socket.onopen?.());
      return socket;
    };
    const streamTimeout = createTtsStream({
      fishApiKey: "fish-key",
      elevenLabsApiKey: "eleven-key",
      openSocket: openSilent,
      onStage,
      fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
        fishBodies.push(String(init?.body));
        return pcm();
      }) as unknown as typeof fetch,
    });
    const fbChunks: number[][] = [];
    for await (const piece of streamTimeout(
      (async function* () {
        yield "Hello. ";
        await new Promise((resolve) => setTimeout(resolve, 55));
        yield "World.";
      })(),
      new AbortController().signal,
      25,
    )) {
      fbChunks.push([...piece]);
    }
    expect(fbChunks).toEqual([[1, 2], [1, 2]]);
    expect(fishBodies.map((raw) => JSON.parse(raw).text)).toEqual(["Hello.", "World."]);
    expect(lines).toEqual([
      { stage: "tts_fallback", fields: { from: "elevenlabs", to: "fish", reason: "no audio in 25 ms" } },
    ]);
  });
});

test("treats tag-only input like [SILENT] or [sigh] as silent across v4 and Fish without sending text or falling back", async () => {
  expect(voicedText("elevenlabs", "[SILENT]", "eleven_v4_turbo")).toBe("");
  expect(voicedText("fish", "[sigh]")).toBe("");
  expect(voicedText("fish", "[SILENT]")).toBe("");

  await withProvider("elevenlabs", "eleven_v4_turbo", async () => {
    const sent: string[] = [];
    let fishCalls = 0;
    const { lines, onStage } = stages();
    const stream = createTtsStream({
      fishApiKey: "fish-key",
      elevenLabsApiKey: "eleven-key",
      onStage,
      openSocket: () => {
        const socket: LiveSocket = {
          readyState: 1,
          send: (raw: string) => void sent.push(raw),
          close() { socket.readyState = 3; },
          onopen: null,
          onmessage: null,
          onerror: null,
          onclose: null,
        };
        queueMicrotask(() => socket.onopen?.());
        return socket;
      },
      fetchImpl: (async () => {
        fishCalls += 1;
        return pcm();
      }) as unknown as typeof fetch,
    });

    const out: number[][] = [];
    for await (const piece of stream((async function* () { yield "[SILENT]"; })(), new AbortController().signal, 200)) {
      out.push([...piece]);
    }
    expect(out).toEqual([]);
    // The dialogue socket opens early (k-ttsopen-1): a silent reply sends no text and no close_socket frame.
    expect(sent.map((raw) => JSON.parse(raw)).filter((frame) => frame.inputs !== undefined || frame.close_socket)).toEqual([]);
    expect(fishCalls).toBe(0);
    expect(lines).toEqual([]);
  });
});

test("createTtsStream turns the adapter's first-audio timing into one tts_first_audio stage line, with no text (k-ttsopen-1)", async () => {
  // Purpose: proves a spoken reply writes one tts_first_audio line with the model and the three timings, and none of the text.
  await withProvider("elevenlabs", "eleven_v4_turbo", async () => {
    const { lines, onStage } = stages();
    const stream = createTtsStream({
      fishApiKey: "fish-key",
      elevenLabsApiKey: "eleven-key",
      onStage,
      openSocket: () => {
        const socket: LiveSocket = {
          readyState: 1,
          send(raw: string) {
            if ((JSON.parse(raw) as { close_socket?: boolean }).close_socket) {
              socket.onmessage?.({ data: JSON.stringify({ audio: Buffer.from([5, 6]).toString("base64") }) });
              socket.onmessage?.({ data: JSON.stringify({ is_final: true }) });
            }
          },
          close() { socket.readyState = 3; },
          onopen: null,
          onmessage: null,
          onerror: null,
          onclose: null,
        };
        queueMicrotask(() => socket.onopen?.());
        return socket;
      },
      fetchImpl: (async () => new Response("unused")) as unknown as typeof fetch,
    });
    for await (const _ of stream((async function* () { yield "secret words"; })(), new AbortController().signal, 200)) {
      // drain
    }
    expect(lines).toHaveLength(1);
    expect(lines[0]!.stage).toBe("tts_first_audio");
    expect(Object.keys(lines[0]!.fields).sort()).toEqual(["first_audio_ms", "model", "open_ms", "wait_ms"]);
    expect(lines[0]!.fields.model).toBe("eleven_v4_turbo");
    expect(JSON.stringify(lines[0])).not.toContain("secret");
  });
});

/** A test address for the owner's service: a reserved `.test` name, so nothing real can answer. */
const SERVICE_URL = "https://tts.example.test/v1/tts";

/** The words a sentence stream gives `createTtsStream`, as an LLM would push them. */
async function* words(items: string[]): AsyncGenerator<string> {
  for (const item of items) yield item;
}

/**
 * The two entry points over one sentence (k-omnivoice-url-1): `createTts` itself, and
 * `createTtsStream`, which speaks every provider but ElevenLabs sentence by sentence through it.
 */
const bothPaths = (options: TtsOptions, signal: AbortSignal = new AbortController().signal) => [
  { path: "createTts", run: () => collect(createTts(options)("hello", signal)) },
  { path: "createTtsStream", run: () => collect(createTtsStream(options)(words(["hel", "lo"]), signal)) },
];

const collect = async (chunks: AsyncIterable<Uint8Array>) => {
  const spoken: number[][] = [];
  for await (const chunk of chunks) spoken.push([...chunk]);
  return spoken;
};

/** A fetch that records each call's address, bearer and redirect mode, and answers with `answer`. */
const capture = (answer: (url: string, init?: RequestInit) => Response) => {
  const calls: { url: string; auth: string | undefined; redirect: RequestRedirect | undefined }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), auth: (init?.headers as Record<string, string> | undefined)?.Authorization, redirect: init?.redirect });
    return answer(String(input), init);
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
};

test("omnivoice without a key, without an address or with a refused address sends no request and Fish speaks with its own key (k-omnivoice-url-1)", async () => {
  // Purpose: proves the dangerous direction: an incomplete omnivoice setting never sends the omnivoice key anywhere.
  await withProvider("omnivoice", "omnivoice", async () => {
    const cases = [
      { name: "address unset", options: { omnivoiceApiKey: "omnivoice-key" }, reason: "OMNIVOICE_URL is not set" },
      { name: "address blank", options: { omnivoiceApiKey: "omnivoice-key", omnivoiceUrl: "  " }, reason: "OMNIVOICE_URL is not set" },
      { name: "key unset", options: { omnivoiceUrl: SERVICE_URL }, reason: "OMNIVOICE_API_KEY is not set" },
      { name: "plain http to a remote host", options: { omnivoiceApiKey: "omnivoice-key", omnivoiceUrl: "http://tts.example.test/v1/tts" }, reason: "OMNIVOICE_URL is invalid" },
      { name: "a query", options: { omnivoiceApiKey: "omnivoice-key", omnivoiceUrl: `${SERVICE_URL}?token=1` }, reason: "OMNIVOICE_URL is invalid" },
      // The Fish host itself: Fish is called once per path, and only with the Fish key.
      { name: "the Fish address", options: { omnivoiceApiKey: "omnivoice-key", omnivoiceUrl: FISH_URL }, reason: "OMNIVOICE_URL is invalid" },
    ];
    for (const testCase of cases) {
      const { calls, fetchImpl } = capture(() => pcm());
      const { lines, onStage } = stages();
      for (const { path, run } of bothPaths({ fishApiKey: "fish-key", ...testCase.options, onStage, fetchImpl })) {
        expect(await run(), `${testCase.name} ${path}`).toEqual([[1, 2]]);
      }
      expect(calls.map((call) => call.url), testCase.name).toEqual([FISH_URL, FISH_URL]);
      expect(calls.every((call) => call.auth === "Bearer fish-key"), testCase.name).toBe(true);
      expect(lines.filter((line) => line.fields.from === "omnivoice"), testCase.name).toEqual([
        { stage: "tts_fallback", fields: { from: "omnivoice", to: "elevenlabs", reason: testCase.reason } },
        { stage: "tts_fallback", fields: { from: "omnivoice", to: "elevenlabs", reason: testCase.reason } },
      ]);
    }
  });
});

test("a valid omnivoice address is called exactly, with the omnivoice bearer and no redirect followed (k-omnivoice-url-1)", async () => {
  await withProvider("omnivoice", "omnivoice", async () => {
    for (const address of [SERVICE_URL, "http://127.0.0.1:8080/custom/speak", " https://tts.example.test/v2/x \n"]) {
      const { calls, fetchImpl } = capture(() => pcm());
      for (const { path, run } of bothPaths({ fishApiKey: "fish-key", omnivoiceApiKey: "omnivoice-key", omnivoiceUrl: address, fetchImpl })) {
        expect(await run(), `${address} ${path}`).toEqual([[1, 2]]);
      }
      expect(calls, address).toEqual([
        { url: address.trim(), auth: "Bearer omnivoice-key", redirect: "manual" },
        { url: address.trim(), auth: "Bearer omnivoice-key", redirect: "manual" },
      ]);
    }
  });
});

test("an omnivoice redirect is refused and Fish speaks; a 503 that echoes the key and address logs the status alone (k-omnivoice-url-1)", async () => {
  await withProvider("omnivoice", "omnivoice", async () => {
    const answers: { name: string; reason: string; omnivoice: () => Response }[] = [
      // With `redirect: "manual"` fetch hands back the 3xx itself (not ok) instead of following it.
      { name: "302", reason: "HTTP 302", omnivoice: () => new Response(null, { status: 302, headers: { location: "https://elsewhere.example.test/" } }) },
      { name: "503", reason: "HTTP 503", omnivoice: () => new Response(`bad key omnivoice-key for ${SERVICE_URL}`, { status: 503 }) },
    ];
    for (const answer of answers) {
      const { calls, fetchImpl } = capture((url) => (url === SERVICE_URL ? answer.omnivoice() : pcm()));
      const { lines, onStage } = stages();
      for (const { path, run } of bothPaths({ fishApiKey: "fish-key", omnivoiceApiKey: "omnivoice-key", omnivoiceUrl: SERVICE_URL, onStage, fetchImpl })) {
        expect(await run(), `${answer.name} ${path}`).toEqual([[1, 2]]);
      }
      expect(calls.map((call) => call.url), answer.name).toEqual([SERVICE_URL, FISH_URL, SERVICE_URL, FISH_URL]);
      expect(calls[1]?.auth, answer.name).toBe("Bearer fish-key");
      const omnivoiceLines = lines.filter((line) => line.fields.from === "omnivoice");
      expect(omnivoiceLines.map((line) => line.fields.reason), answer.name).toEqual([answer.reason, answer.reason]);
      const logged = JSON.stringify(lines);
      for (const leaked of ["omnivoice-key", "example.test", "bad key"]) expect(logged.includes(leaked), `${answer.name} ${leaked}`).toBe(false);
    }
  });
});

test("on both paths an aborted omnivoice sentence and a failure after its first chunk never fall back (k-omnivoice-url-1)", async () => {
  await withProvider("omnivoice", "omnivoice", async () => {
    const options = { fishApiKey: "fish-key", omnivoiceApiKey: "omnivoice-key", omnivoiceUrl: SERVICE_URL };
    // fetch rejects with the signal's AbortError when the signal is already aborted (WHATWG fetch, step "abort the fetch").
    const aborting = capture((_url, init) => {
      if (init?.signal?.aborted) throw init.signal.reason;
      return pcm();
    });
    const stopped = new AbortController();
    stopped.abort();
    const abortLines = stages();
    for (const { path, run } of bothPaths({ ...options, onStage: abortLines.onStage, fetchImpl: aborting.fetchImpl }, stopped.signal)) {
      await run().catch(() => undefined);
      expect(aborting.calls.every((call) => call.url === SERVICE_URL), path).toBe(true);
    }
    expect(abortLines.lines).toEqual([]);

    const breaking = capture(() =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([1, 2]));
            // A tick later, so the first chunk is read before the stream breaks.
            setTimeout(() => controller.error(new Error("mid-stream")), 0);
          },
        }),
      ));
    const breakLines = stages();
    for (const { path, run } of bothPaths({ ...options, onStage: breakLines.onStage, fetchImpl: breaking.fetchImpl })) {
      await expect(run(), path).rejects.toThrow("mid-stream");
    }
    expect(breaking.calls.map((call) => call.url)).toEqual([SERVICE_URL, SERVICE_URL]);
    expect(breakLines.lines).toEqual([]);
  });
});
