// Seam tests for HomeLLM and HomeLLMStream: verifies intake forwarding, DEVICE_TAG, missing owner text, barge-in cut propagation, and a round's end as LiveKit's flush mark, without network or models.

import { beforeAll, describe, expect, it } from "bun:test";
import { APIError, initializeLogger, isFlushSentinel, llm } from "@livekit/agents";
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
