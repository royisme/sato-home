// Seam tests for HomeLLM and HomeLLMStream: verifies intake forwarding, DEVICE_TAG, missing owner text, barge-in cut propagation, and a round's end as LiveKit's flush mark, without network or models.

import { beforeAll, describe, expect, it } from "bun:test";
import { APIError, initializeLogger, isFlushSentinel, llm } from "@livekit/agents";
import type { OwnerOptions } from "../../coordinator/intake";
import { DEVICE_TAG, HomeLLM, PAGE_TAG, REPLY_TO_EXTRA } from "./home-llm";

beforeAll(() => {
  initializeLogger({ pretty: false, level: "silent" });
});

describe("HomeLLM", () => {
  it("routes the last user message to intake with DEVICE_TAG, streams deltas in order, and stamps chunks with the reply's owner seq", async () => {
    // Purpose: prove HomeLLM routes only the last owner message with DEVICE_TAG and puts the owner seq in every content chunk's delta.extra (d-issues-2, #135).
    const ownerCalls: Array<{ conv: string; text: string; tag?: string }> = [];

    const homeLlm = new HomeLLM({
      intake: {
        async *owner(conv, text, options) {
          ownerCalls.push({ conv, text, tag: options?.tag });
          options?.onSeq?.(42);
          yield "first ";
          yield "second";
        },
        cut: () => {},
      },
    });

    const chatCtx = llm.ChatContext.empty();
    chatCtx.addMessage({ role: "user", content: "earlier ignored message" });
    chatCtx.addMessage({ role: "assistant", content: "earlier reply" });
    chatCtx.addMessage({ role: "user", content: "turn on the lamp" });

    const stream = homeLlm.chat({ chatCtx });
    const chunks: string[] = [];
    const extras: Array<Record<string, unknown> | undefined> = [];
    for await (const chunk of stream) {
      if (chunk.delta?.content) {
        chunks.push(chunk.delta.content);
        extras.push(chunk.delta.extra);
      }
    }

    expect(ownerCalls).toEqual([{ conv: "device", text: "turn on the lamp", tag: DEVICE_TAG }]);
    expect(chunks).toEqual(["first ", "second"]);
    expect(extras).toEqual([{ [REPLY_TO_EXTRA]: 42 }, { [REPLY_TO_EXTRA]: 42 }]);
  });

  it("emits no_owner_words and skips intake when no owner message is last", async () => {
    let ownerCalled = false;
    const stages: string[] = [];

    const homeLlm = new HomeLLM({
      onStage: (stage) => stages.push(stage),
      intake: {
        async *owner() {
          ownerCalled = true;
          yield "unexpected";
        },
        cut: () => {},
      },
    });

    const emptyCtx = llm.ChatContext.empty();
    const emptyChunks = [];
    for await (const chunk of homeLlm.chat({ chatCtx: emptyCtx })) emptyChunks.push(chunk);

    const assistantLastCtx = llm.ChatContext.empty();
    assistantLastCtx.addMessage({ role: "user", content: "hi" });
    assistantLastCtx.addMessage({ role: "assistant", content: "hello" });
    const assistantChunks = [];
    for await (const chunk of homeLlm.chat({ chatCtx: assistantLastCtx })) assistantChunks.push(chunk);

    expect(ownerCalled).toBe(false);
    expect(emptyChunks).toEqual([]);
    expect(assistantChunks).toEqual([]);
    expect(stages).toEqual(["no_owner_words", "no_owner_words"]);
  });

  it("calls intake.cut('device') once and stops reading when LiveKit closes the stream", async () => {
    // Purpose: prove a stream LiveKit closes on barge-in calls intake.cut (not abort) for 'device' once (k-voicejoin-1).
    const cuts: string[] = [];
    const seen: string[] = [];
    let releaseSecond!: () => void;
    const secondReady = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });

    const homeLlm = new HomeLLM({
      intake: {
        async *owner() {
          yield "one";
          await secondReady;
          yield "two";
        },
        cut: (conv) => {
          cuts.push(conv);
          releaseSecond();
        },
      },
    });

    const chatCtx = llm.ChatContext.empty();
    chatCtx.addMessage({ role: "user", content: "stop this" });
    const stream = homeLlm.chat({ chatCtx });

    const first = await stream.next();
    expect(first.done).toBe(false);
    if (!first.done && first.value.delta?.content) seen.push(first.value.delta.content);

    stream.close();
    stream.close();

    const after = await stream.next();
    expect(after.done).toBe(true);
    expect(cuts).toEqual(["device"]);
    expect(seen).toEqual(["one"]);
  });

  it("propagates errors unchanged and never wraps as LiveKit APIError", async () => {
    const boom = new Error("turn failed");
    let attempts = 0;

    const homeLlm = new HomeLLM({
      intake: {
        async *owner() {
          attempts += 1;
          throw boom;
        },
        cut: () => {},
      },
    });

    const chatCtx = llm.ChatContext.empty();
    chatCtx.addMessage({ role: "user", content: "fail" });

    const errors: unknown[] = [];
    homeLlm.on("error", (ev) => errors.push(ev.error));

    const stream = homeLlm.chat({ chatCtx });
    for await (const _chunk of stream) {
      // drain
    }

    expect(attempts).toBe(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBe(boom);
    expect(errors[0] instanceof APIError).toBe(false);
  });

  it("routes a page LLM to intake.owner('page', ...) with PAGE_TAG and cuts 'page' when LiveKit closes the stream", async () => {
    // Purpose: prove conv 'page' passes PAGE_TAG to intake.owner and a stream LiveKit closes calls intake.cut for 'page' (k-voicejoin-1).
    const ownerCalls: Array<{ conv: string; text: string; tag?: string }> = [];
    const cuts: string[] = [];
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const homeLlm = new HomeLLM({
      conv: "page",
      intake: {
        async *owner(conv, text, options) {
          ownerCalls.push({ conv, text, tag: options?.tag });
          yield "hi page";
          await hold;
        },
        cut: (conv) => {
          cuts.push(conv);
          release();
        },
      },
    });

    const chatCtx = llm.ChatContext.empty();
    chatCtx.addMessage({ role: "user", content: "check status" });
    const stream = homeLlm.chat({ chatCtx });
    const first = await stream.next();
    expect(first.done).toBe(false);
    stream.close();
    const after = await stream.next();
    expect(after.done).toBe(true);

    expect(ownerCalls).toEqual([{ conv: "page", text: "check status", tag: PAGE_TAG }]);
    expect(cuts).toEqual(["page"]);
  });

  it("states the [SILENT] contract in each voice room's tag and claims no speaker (k-heardfacts-1)", async () => {
    // Purpose: the tag of each voice room states the [SILENT] contract that this stream enforces, and claims no speaker.
    for (const conv of ["device", "page"] as const) {
      const tags: string[] = [];
      const homeLlm = new HomeLLM({
        conv,
        intake: {
          async *owner(_conv, _text, options) {
            tags.push(options?.tag ?? "");
            yield "[SILENT] 我在";
          },
          cut: () => {},
        },
      });

      const chatCtx = llm.ChatContext.empty();
      chatCtx.addMessage({ role: "user", content: "room talk" });
      const chunks: string[] = [];
      for await (const chunk of homeLlm.chat({ chatCtx })) {
        if (chunk.delta?.content) chunks.push(chunk.delta.content);
      }

      expect(chunks).toEqual([]);
      expect(tags).toHaveLength(1);
      expect(tags[0]!.endsWith("A reply that is empty or starts with [SILENT] sends nothing.")).toBe(true);
      expect(tags[0]).not.toContain("The owner");
    }
  });

  it("puts LiveKit's flush mark between one round's text and the next round's (d-voiceflush-1)", async () => {
    // Purpose: prove a segment end from intake becomes a FlushSentinel in the stream, in order with the text.
    const homeLlm = new HomeLLM({
      intake: {
        async *owner(_conv, _text, options) {
          yield "第一句。";
          options!.onSegmentEnd!();
          yield "第二句。";
        },
        cut: () => {},
      },
    });

    const chatCtx = llm.ChatContext.empty();
    chatCtx.addMessage({ role: "user", content: "说两句" });
    const items: unknown[] = [];
    for await (const item of homeLlm.chat({ chatCtx })) items.push(item);

    expect(items).toHaveLength(3);
    expect((items[0] as llm.ChatChunk).delta?.content).toBe("第一句。");
    expect(isFlushSentinel(items[1])).toBe(true);
    expect((items[2] as llm.ChatChunk).delta?.content).toBe("第二句。");
  });

  it("puts nothing for a segment end once the stream is aborted (d-voiceflush-1)", async () => {
    // Purpose: prove a segment end that arrives after LiveKit closed the stream puts no flush mark.
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let marked!: () => void;
    const segmentEnded = new Promise<void>((resolve) => {
      marked = resolve;
    });
    const homeLlm = new HomeLLM({
      intake: {
        async *owner(_conv, _text, options) {
          yield "one";
          await hold;
          options!.onSegmentEnd!();
          marked();
        },
        cut: () => release(),
      },
    });

    const chatCtx = llm.ChatContext.empty();
    chatCtx.addMessage({ role: "user", content: "stop" });
    const stream = homeLlm.chat({ chatCtx });
    const puts: unknown[] = [];
    const queue = (stream as unknown as { queue: { put(item: unknown): void } }).queue;
    const put = queue.put.bind(queue);
    queue.put = (item) => {
      puts.push(item);
      put(item);
    };

    const first = await stream.next();
    expect(first.done).toBe(false);
    stream.close();
    await segmentEnded;
    await new Promise((resolve) => setTimeout(resolve, 5));

    expect(puts.filter((item) => isFlushSentinel(item))).toEqual([]);
  });

  it("suppresses [SILENT] replies split across deltas without emitting chunks or flush marks", async () => {
    let finished = false;
    const homeLlm = new HomeLLM({
      intake: {
        async *owner(_conv, _text, options) {
          yield "  ";
          yield "[SIL";
          yield "ENT]";
          yield " trailing note";
          options?.onSegmentEnd?.();
          finished = true;
        },
        cut: () => {},
      },
    });

    const chatCtx = llm.ChatContext.empty();
    chatCtx.addMessage({ role: "user", content: "Hyvä." });
    const items: unknown[] = [];
    for await (const item of homeLlm.chat({ chatCtx })) items.push(item);

    expect(finished).toBe(true);
    expect(items).toEqual([]);
  });
});

describe("HomeLLM voice_reply (k-voiceturn-1)", () => {
  const STOPPED = 1000;
  const ZERO = STOPPED * 1000;
  const METRICS = { stoppedSpeakingAt: STOPPED, transcriptionDelay: 0.12, endOfTurnDelay: 0.25 };

  /** One stream over a fake intake and a fake clock; returns the one voice_reply it logged. */
  const runReply = async (
    body: (at: (ms: number) => void, options: OwnerOptions, message: llm.ChatMessage) => AsyncIterable<string>,
    withMetrics = true,
  ): Promise<Record<string, unknown> | undefined> => {
    const stages: Array<{ stage: string; fields?: Record<string, unknown> }> = [];
    let clock = ZERO + 300;
    const at = (ms: number) => { clock = ZERO + ms; };
    const chatCtx = llm.ChatContext.empty();
    const message = chatCtx.addMessage({ role: "user", content: "hello", ...(withMetrics ? { metrics: { ...METRICS } } : {}) });
    const homeLlm = new HomeLLM({
      now: () => clock,
      onStage: (stage, fields) => stages.push({ stage, fields }),
      intake: {
        async *owner(_conv, _text, options) {
          yield* body(at, options ?? {}, message);
        },
        cut: () => {},
      },
    });
    for await (const _chunk of homeLlm.chat({ chatCtx })) {
      // drain
    }
    const replies = stages.filter((stage) => stage.stage === "voice_reply");
    expect(replies).toHaveLength(1);
    return replies[0]!.fields;
  };

  it("logs end text with every time but tool_ms for a text reply", async () => {
    // Purpose: a reply with text and metrics has one voice_reply from the owner's last word, with no tool_ms.
    const fields = await runReply(async function* (at, options) {
      options.onSeq?.(42);
      at(400);
      yield "hello";
      at(500);
    });
    expect(fields).toEqual({ room: "device", seq: 42, end: "text", stt_ms: 120, turn_ms: 250, text_ms: 400, end_ms: 500 });
  });

  it("logs tool_ms before text_ms when a round ended in tool calls before any text", async () => {
    // Purpose: the brain's tool call first puts tool_ms at the round end, before the first speakable text.
    const fields = await runReply(async function* (at, options) {
      options.onSeq?.(7);
      at(350);
      options.onSegmentEnd?.();
      at(600);
      yield "looking";
      at(800);
    });
    expect(fields).toEqual({ room: "device", seq: 7, end: "text", stt_ms: 120, turn_ms: 250, tool_ms: 350, text_ms: 600, end_ms: 800 });
    expect(fields!.tool_ms as number).toBeLessThan(fields!.text_ms as number);
  });

  it("logs end cut with tool_ms and end_ms and no text_ms when aborted in the silence", async () => {
    // Purpose: a reply cut after a tool round and before any text still says how long the owner waited and that it was cut.
    const stages: Array<{ stage: string; fields?: Record<string, unknown> }> = [];
    let clock = ZERO + 350;
    const hold = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<void>();
    const chatCtx = llm.ChatContext.empty();
    chatCtx.addMessage({ role: "user", content: "hello", metrics: { ...METRICS } });
    const homeLlm = new HomeLLM({
      now: () => clock,
      onStage: (stage, fields) => stages.push({ stage, fields }),
      intake: {
        async *owner(_conv, _text, options) {
          options?.onSeq?.(9);
          options?.onSegmentEnd?.();
          ready.resolve();
          await hold.promise;
        },
        cut: () => {
          clock = ZERO + 700;
          hold.resolve();
        },
      },
    });
    const stream = homeLlm.chat({ chatCtx });
    const pending = stream.next();
    await ready.promise;
    stream.close();
    expect((await pending).done).toBe(true);
    expect(stages.filter((stage) => stage.stage === "voice_reply")).toEqual([
      { stage: "voice_reply", fields: { room: "device", seq: 9, end: "cut", stt_ms: 120, turn_ms: 250, tool_ms: 350, end_ms: 700 } },
    ]);
  });

  it("writes no tool_ms for a round end that came after text", async () => {
    // Purpose: with the mouth on intake also calls onSegmentEnd at the reply's end; text already came, so it is not a tool call.
    const fields = await runReply(async function* (at, options) {
      options.onSeq?.(5);
      at(300);
      yield "first ";
      at(500);
      options.onSegmentEnd?.();
      at(600);
      yield "second";
      at(700);
    });
    expect(fields).toEqual({ room: "device", seq: 5, end: "text", stt_ms: 120, turn_ms: 250, text_ms: 300, end_ms: 700 });
  });

  it("logs end silent without tool_ms or text_ms for a [SILENT] reply with the mouth's segment end", async () => {
    // Purpose: a silent reply keeps the metrics times but writes neither tool_ms nor text_ms.
    const fields = await runReply(async function* (at, options) {
      options.onSeq?.(11);
      at(300);
      yield "[SILENT]";
      at(400);
      options.onSegmentEnd?.();
      at(500);
    });
    expect(fields).toEqual({ room: "device", seq: 11, end: "silent", stt_ms: 120, turn_ms: 250, end_ms: 500 });
    expect(fields).not.toHaveProperty("tool_ms");
    expect(fields).not.toHaveProperty("text_ms");
  });

  it("logs end failed and still propagates the error to LiveKit when intake throws", async () => {
    // Purpose: a throwing intake writes end failed with the times it has and the error still reaches LiveKit unchanged.
    const boom = new Error("turn failed");
    const stages: Array<{ stage: string; fields?: Record<string, unknown> }> = [];
    const chatCtx = llm.ChatContext.empty();
    chatCtx.addMessage({ role: "user", content: "hello", metrics: { ...METRICS } });
    const homeLlm = new HomeLLM({
      now: () => ZERO + 300,
      onStage: (stage, fields) => stages.push({ stage, fields }),
      intake: {
        async *owner(_conv, _text, options) {
          options?.onSeq?.(13);
          throw boom;
        },
        cut: () => {},
      },
    });
    const errors: unknown[] = [];
    homeLlm.on("error", (ev) => errors.push(ev.error));
    for await (const _chunk of homeLlm.chat({ chatCtx })) {
      // drain
    }
    expect(errors).toEqual([boom]);
    expect(stages.filter((stage) => stage.stage === "voice_reply")).toEqual([
      { stage: "voice_reply", fields: { room: "device", seq: 13, end: "failed", stt_ms: 120, turn_ms: 250, end_ms: 300 } },
    ]);
  });

  it("reads metrics at the end of the run, and writes only room, seq and end when they were never set", async () => {
    // Purpose: LiveKit fills the owner message's metrics after an early reply starts; with no metrics the line has no times.
    const late = await runReply(async function* (at, options, message) {
      options.onSeq?.(21);
      message.metrics = { ...METRICS };
      at(400);
      yield "hello";
      at(500);
    }, false);
    expect(late).toEqual({ room: "device", seq: 21, end: "text", stt_ms: 120, turn_ms: 250, text_ms: 400, end_ms: 500 });

    const never = await runReply(async function* (at, options) {
      options.onSeq?.(22);
      at(400);
      yield "hello";
      at(500);
    }, false);
    expect(never).toEqual({ room: "device", seq: 22, end: "text" });
  });
});
