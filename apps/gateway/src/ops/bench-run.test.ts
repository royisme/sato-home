// k-bench-1: measure pi-ai's faux stream against a fake clock, including stop and provider-reported usage edge cases.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, type Usage } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxThinking } from "@earendil-works/pi-ai/providers/faux";
import { followPiFile } from "../agent/pi-providers";
import { openDb } from "../db/open";
import { createBench } from "./bench-run";
import type { BenchModel, BenchRun } from "./bench-store";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

function temp() {
  const dir = mkdtempSync(join(tmpdir(), "bench-test-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const MODEL = { provider: "faux", model: "minimax-test", thinking: "high" } satisfies BenchModel;
const ANSWER = "text".repeat(10);
const TOKENS: Usage = { input: 20, output: 100, reasoning: 10, cacheRead: 4, cacheWrite: 5, totalTokens: 129,
  cost: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1, total: 4 } };

async function rig(usage?: Usage, clockStep = 100) {
  const dir = temp();
  const db = await openDb(join(dir, "test.sqlite"));
  cleanups.push(db.close);
  const faux = fauxProvider({ api: "openai-completions", models: [{ id: MODEL.model, reasoning: true }], tokenSize: { min: 1, max: 1 } });
  const registry = createModels();
  const model = { ...faux.getModel(), thinkingLevelMap: { high: null } };
  registry.setProvider({ ...faux.provider, getModels: () => [model] });
  let followed = 0;
  const models = followPiFile(registry, () => { followed++; });
  let clock = 0;
  const bench = createBench({ database: db.database, promptDir: dir, secretValues: () => [],
    now: () => { const at = clock; clock += clockStep; return at; },
    models: {
      getModel: models.getModel,
      streamSimple: (given, context, options) => {
        const stream = models.streamSimple(given, context, options);
        if (usage === undefined) return stream;
        // faux.js estimates its own usage even for a scripted answer. Replace only that terminal
        // field to emulate the counts (or missing fields) returned by pi-ai's other providers.
        const measured = createAssistantMessageEventStream();
        void (async () => {
          for await (const event of stream) {
            measured.push(event.type === "done" ? { ...event, message: { ...event.message, usage } } : event);
          }
          measured.end();
        })().catch((error) => {
          measured.push({ type: "error", reason: "error", error: fauxAssistantMessage([], { stopReason: "error", errorMessage: String(error) }) });
        });
        return measured;
      },
    },
  });
  const run = async (ref: BenchModel = MODEL, patch: { system?: string; maxTokens?: number } = {}): Promise<BenchRun> => {
    const batch = await bench.start({ prompt: " owner text ", models: [ref], repeats: 1, ...patch });
    for (let attempt = 0; attempt < 500; attempt++) {
      const read = await bench.get(batch!.id);
      if (read?.status === "finished") return read.runs[0]!;
      await Bun.sleep(1);
    }
    throw new Error("faux batch did not finish");
  };
  return { bench, faux, run, followed: () => followed };
}

test("times thinking and text pieces, reports provider tokens and uses the answer interval when reasoning is known", async () => {
  const h = await rig(TOKENS);
  h.faux.setResponses([(context, options, _state, model) => {
    expect(context.messages.map(({ role, content }) => ({ role, content }))).toEqual([
      { role: "system", content: "owner system" }, { role: "user", content: " owner text " },
    ]);
    expect(context.messages.some((entry) => entry.role === "system" && entry.toolsAdded?.length)).toBe(false);
    expect(options).toMatchObject({ maxTokens: 321, reasoning: "medium", maxRetries: 0, cacheRetention: "none",
      disableContinuation: true, signal: expect.any(AbortSignal) });
    expect(options?.sessionId).toBeUndefined();
    // The faux provider has no wire payload of its own. Call the installed pi-ai hook with the MiniMax payload.
    expect(options?.onPayload?.({ stream: true }, model)).toEqual({ stream: true, reasoning_split: true });
    return fauxAssistantMessage([fauxThinking("plan"), fauxText(""), fauxText(ANSWER)], { stopReason: "length" });
  }]);
  const run = await h.run(MODEL, { system: "owner system", maxTokens: 321 });
  expect(h.followed()).toBe(1);
  expect(run).toMatchObject({ firstToken: 100, firstAnswer: 200, lastAnswer: 1100, total: 1200, textPieces: 10,
    thinkingSent: "medium", basis: "answer", answerTps: 100, answerTpsReason: null, reasoningUnreported: false,
    charsPerSecond: null, answer: ANSWER, stopReason: "length" });
  expect(run.tokens).toEqual({ input: 20, output: 100, reasoning: 10, cacheRead: 4, cacheWrite: 5 });
  expect(run.overallTps).toBeCloseTo(100 / 1.2);
});

for (const reasoning of [0, undefined]) {
  test(`reasoning ${String(reasoning)} with a thinking piece uses the with-thinking interval`, async () => {
    const h = await rig({ ...TOKENS, reasoning });
    h.faux.setResponses([fauxAssistantMessage([fauxThinking("plan"), fauxText(ANSWER)])]);
    expect(await h.run()).toMatchObject({ tokens: { reasoning: null }, basis: "with-thinking", answerTps: 100,
      reasoningUnreported: false });
  });

  test(`reasoning ${String(reasoning)} without a thinking piece uses the answer interval and flags possible hidden thinking`, async () => {
    const h = await rig({ ...TOKENS, reasoning });
    h.faux.setResponses([fauxAssistantMessage(ANSWER)]);
    const run = await h.run();
    expect(run).toMatchObject({ tokens: { reasoning: reasoning ?? null }, basis: "answer", reasoningUnreported: true,
      firstToken: 100, firstAnswer: 100, lastAnswer: 1000, total: 1100 });
    expect(run.answerTps).toBeCloseTo(100 / 0.9);
  });
}

test("missing text usage leaves every token null and reports characters per second", async () => {
  const h = await rig({ ...TOKENS, output: 0 });
  h.faux.setResponses([(context, options) => {
    expect(context.messages.map((entry) => entry.role)).toEqual(["user"]);
    expect(options?.reasoning).toBeUndefined();
    expect(options?.maxTokens).toBeUndefined();
    return fauxAssistantMessage("😀".repeat(20));
  }]);
  const run = await h.run({ ...MODEL, thinking: "off" });
  expect(run).toMatchObject({ tokens: { input: null, output: null, reasoning: null, cacheRead: null, cacheWrite: null },
    thinkingSent: "off", answerTps: null, basis: null, answerTpsReason: "usage_not_reported", overallTps: null,
    reasoningUnreported: false });
  expect(run.charsPerSecond).toBeCloseTo(20 / 1.1);
});

test("a provider reporting output at or below positive reasoning has no answer rate", async () => {
  for (const output of [10, 9]) {
    const h = await rig({ ...TOKENS, output });
    h.faux.setResponses([fauxAssistantMessage([fauxThinking("plan"), fauxText(ANSWER)])]);
    const run = await h.run();
    expect(run).toMatchObject({ answerTps: null, basis: null, answerTpsReason: "output_not_above_reasoning" });
    expect(run.overallTps).toBeCloseTo(output / 1.2);
  }
});

test("zero total time never yields an overall or character rate", async () => {
  for (const output of [0, 10]) {
    const h = await rig({ ...TOKENS, reasoning: 0, output }, 0);
    h.faux.setResponses([fauxAssistantMessage(ANSWER)]);
    expect(await h.run()).toMatchObject({ firstToken: 0, firstAnswer: 0, total: 0, overallTps: null, charsPerSecond: null });
  }
});

test("the with-thinking threshold uses firstToken and accepts a span of exactly 500 ms", async () => {
  const h = await rig({ ...TOKENS, reasoning: 0 }, 50);
  h.faux.setResponses([fauxAssistantMessage([fauxThinking("plan"), fauxText(ANSWER)])]);
  expect(await h.run()).toMatchObject({ firstToken: 50, firstAnswer: 100, lastAnswer: 550,
    basis: "with-thinking", answerTps: 200, answerTpsReason: null });
});

test("piece count and elapsed span each independently suppress answer TPS", async () => {
  const few = await rig(TOKENS);
  few.faux.setResponses([fauxAssistantMessage("text".repeat(9))]);
  expect(await few.run()).toMatchObject({ answerTps: null, basis: null, textPieces: 9,
    firstAnswer: 100, lastAnswer: 900, answerTpsReason: "too_few_text_pieces" });

  const fast = await rig(TOKENS, 50);
  fast.faux.setResponses([fauxAssistantMessage(ANSWER)]);
  expect(await fast.run()).toMatchObject({ answerTps: null, basis: null, textPieces: 10,
    firstAnswer: 50, lastAnswer: 500, answerTpsReason: "span_too_short" });
});

test("empty deltas do not establish times, zero counts stay zero, and unknown pairs never stream", async () => {
  const h = await rig({ ...TOKENS, output: 0, reasoning: 0 });
  h.faux.setResponses([fauxAssistantMessage([fauxThinking(""), fauxText("")])]);
  expect(await h.run()).toMatchObject({ firstToken: null, firstAnswer: null, lastAnswer: null, total: 100, textPieces: 0,
    answerTps: null, answerTpsReason: "too_few_text_pieces", overallTps: 0, tokens: { output: 0, reasoning: 0 } });
  expect(await h.run({ ...MODEL, model: "missing" })).toMatchObject({ status: "error", stopReason: "error",
    thinkingSent: null, total: null, error: "model is not registered" });
  expect(h.faux.state.callCount).toBe(1);
});

test("stop mid-stream preserves text already received and never launches the next repeat", async () => {
  const dir = temp();
  const db = await openDb(join(dir, "partial.sqlite"));
  cleanups.push(db.close);
  const faux = fauxProvider({ tokenSize: { min: 1, max: 1 } });
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses([fauxAssistantMessage(ANSWER)]);
  let tick = 0;
  let id = "";
  const bench = createBench({ database: db.database, models, promptDir: dir, secretValues: () => [], now: () => {
    // Zero, then two text pieces. pi-ai's faux.js checks the signal between chunks.
    if (tick === 2) bench.stop(id);
    return tick++ * 100;
  } });
  const model = faux.getModel();
  const batch = await bench.start({ prompt: "hello", models: [{ provider: model.provider, model: model.id, thinking: "off" }], repeats: 2 });
  id = batch!.id;
  for (let attempt = 0; attempt < 500; attempt++) {
    const read = await bench.get(id);
    if (read?.status === "stopped") {
      expect(read.runs).toHaveLength(1);
      expect(read.runs[0]).toMatchObject({ status: "stopped", stopReason: "aborted", error: null });
      expect(read.runs[0]?.answer).toStartWith("texttext");
      expect(read.runs[0]?.answer.length).toBeLessThan(ANSWER.length);
      expect(faux.state.callCount).toBe(1);
      return;
    }
    await Bun.sleep(1);
  }
  throw new Error("faux stream did not stop");
});

