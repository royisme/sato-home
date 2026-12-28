// The overflow guard trims a request past the model's budget and retries one refused for its length once, without running a tool again; ordinary errors pass untouched, and a terminal overflow is never run again by intake (k-context-overflow-1).
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import type { AssistantMessage, Context, Message, ToolResultMessage } from "@earendil-works/pi-ai";
import { createModels, type Models } from "@earendil-works/pi-ai/models";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { openDb } from "../db/open";
import { createJournal } from "../coordinator/journal";
import { createIntake } from "../coordinator/intake";
import type { OverflowStore } from "../agent/overflow-store";
import { ContextOverflowError, createOverflowGuard, estimateRequestTokens, hardLimitTokens, isContextOverflowError, isTerminalOverflow, trimForOverflow, ZERO_USAGE } from "./context-overflow";
import { createController } from "./turn";
import type { TurnTools } from "./tool-runtime";

const assistant = (content: AssistantMessage["content"]): AssistantMessage => ({
  role: "assistant", content, api: "faux", provider: "faux", model: "faux-1", usage: ZERO_USAGE, stopReason: "toolUse", timestamp: 0,
});
const result = (id: string, text: string): ToolResultMessage => ({ role: "toolResult", toolCallId: id, toolName: "lookup", content: [{ type: "text", text }], isError: false, timestamp: 0 });
const user = (content: string): Message => ({ role: "user", content, timestamp: 0 });
const textOf = (message: Message | undefined): string =>
  message === undefined || typeof message.content === "string" ? (message?.content as string | undefined) ?? "" : message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");

test("isContextOverflowError matches provider overflow texts and rejects rate limits, auth, server and network errors", () => {
  for (const text of [
    "400 {\"error\":{\"code\":\"context_length_exceeded\"}}",
    "This model's maximum context length is 128000 tokens. However, your messages resulted in 130000 tokens.",
    "prompt is too long: 210000 tokens > 200000 maximum",
    "The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).",
    "413 Request Entity Too Large",
    new Error("Your input exceeds the context window of this model"),
    { errorMessage: "too many tokens in the request" },
  ]) expect(isContextOverflowError(text)).toBe(true);
  for (const text of [
    "429 Too Many Requests",
    "Rate limit reached for requests: Limit 30000 tokens per minute",
    "401 Unauthorized: invalid x-api-key",
    "403 Forbidden",
    "500 Internal Server Error",
    "502 Bad Gateway",
    "503 Service Unavailable",
    new Error("fetch failed: ECONNRESET"),
    new Error("Request timed out"),
    "RESOURCE_EXHAUSTED: quota exceeded",
  ]) expect(isContextOverflowError(text)).toBe(false);
});

test("hardLimitTokens keeps 95% of the window less a capped output reserve, and none for a model with no window", () => {
  expect(hardLimitTokens({ contextWindow: 128_000, maxTokens: 16_384 })).toBe(Math.floor((128_000 - 8_192) * 0.95));
  expect(hardLimitTokens({ contextWindow: 2_000, maxTokens: 100 })).toBe(Math.floor(1_900 * 0.95));
  expect(hardLimitTokens({ contextWindow: 0, maxTokens: 100 })).toBeUndefined();
});

/** System, a summary and two history lines, the trigger, five tool rounds (one with thinking), then joined words. */
const turnMessages = (): Message[] => {
  const big = (tag: string) => `${tag} `.repeat(1_500);
  const calls = [1, 2, 3, 4, 5].flatMap((n) => [
    assistant([...(n === 1 ? [fauxThinking("plan")] : []), fauxToolCall("lookup", { q: n }, { id: `c${n}` })]),
    result(`c${n}`, n === 2 ? `${big("r2")} saved in full at persona/.overflow/r2.txt` : big(`r${n}`)),
  ]);
  return [
    { role: "system", content: "SYSTEM", toolsAdded: [{ name: "lookup", description: "Looks up.", parameters: { type: "object", properties: {} } }], timestamp: 0 },
    user("[summary] Your own summary of the earlier lines"),
    user(big("old owner words")),
    { ...assistant([fauxText(big("old reply"))]), stopReason: "stop" },
    user("TRIGGER"),
    ...calls,
    user("JOINED"),
  ];
};
/** The index of the trigger in `turnMessages`, and the count of messages up to it. */
const TRIGGER = 4;

test("trimForOverflow goes level 1, 2, 3 and never touches the system message, assistant messages, pairing, the trigger or joined words", () => {
  const given = turnMessages();
  let saves = 0;
  const overflow: OverflowStore = { save: () => ({ path: `.overflow/saved-${++saves}.txt`, relativePath: "", bytes: 0, lines: 0 }) };
  const saved = new Map<string, string>();
  const base = { baseMessageCount: TRIGGER + 1, historyEndIndex: TRIGGER, tracePath: "turns/telegram/7.jsonl", overflow, saved };

  const one = trimForOverflow(given, { ...base, targetTokens: estimateRequestTokens(given) - 1 });
  expect(one.level).toBe(1);
  expect(textOf(one.messages[6])).toBe(`[cleared tool result: call=c1, tool=lookup, chars=${textOf(given[6]).length}, trace=turns/telegram/7.jsonl, file=.overflow/saved-1.txt]`);
  // A result that already names its saved file keeps that file and is not saved again.
  expect(textOf(one.messages[8])).toContain("file=persona/.overflow/r2.txt]");
  expect(saves).toBe(1);
  expect(one.messages.slice(10)).toEqual(given.slice(10));

  const two = trimForOverflow(given, { ...base, targetTokens: estimateRequestTokens(one.messages) - 1 });
  expect(two.level).toBe(2);
  expect(textOf(two.messages[10])).toStartWith("[cleared tool result: call=c3,");
  expect(two.messages.slice(11)).toEqual(given.slice(11));
  // The memo keeps c1's file across both trims; only c3 is saved anew.
  expect(textOf(two.messages[6])).toBe(textOf(one.messages[6]));
  expect(saves).toBe(2);

  const three = trimForOverflow(given, { ...base, targetTokens: 50 });
  expect(three.level).toBe(3);
  expect(three.messages[0]).toBe(given[0]!);
  expect(textOf(three.messages[1])).toStartWith("[summary]");
  expect(textOf(three.messages[2])).toBe("[history] Earlier lines (2 messages) were omitted from this request due to context size. The original lines remain in the conversation journal and can be read with conversation_read.");
  expect(textOf(three.messages[3])).toBe("TRIGGER");
  expect(textOf(three.messages.at(-1))).toBe("JOINED");
  const kept = three.messages.slice(4, -1);
  expect(kept.filter((message) => message.role === "assistant")).toEqual(given.slice(TRIGGER + 1, -1).filter((message) => message.role === "assistant"));
  expect(kept.map((message) => (message.role === "toolResult" ? message.toolCallId : message.role === "assistant" ? message.content.at(-1)!.type : ""))).toEqual(
    ["toolCall", "c1", "toolCall", "c2", "toolCall", "c3", "toolCall", "c4", "toolCall", "c5"],
  );
  expect((kept[0] as AssistantMessage).content[0]).toEqual(fauxThinking("plan"));
  expect(three.omitted).toHaveLength(6);
  // Nothing left to trim gives `trimmed: false`.
  expect(trimForOverflow(three.messages.slice(0, 1), { ...base, targetTokens: 1 }).trimmed).toBe(false);
});

test("the guard trims a round-1 request past the hard line before it is sent, and retries a thrown overflow once trimmed", async () => {
  const model = { api: "faux", provider: "faux", id: "tiny", contextWindow: 2_000, maxTokens: 100 };
  const context: Context = { messages: [{ role: "system", content: "SYSTEM", timestamp: 0 }, ...Array.from({ length: 30 }, (_, n) => user(`line ${n} `.repeat(40))), user("TRIGGER")] };
  const request = normalizeContext(context);
  const stages: [string, Record<string, unknown>][] = [];
  const sent: { messages: Message[]; trimmed: readonly string[] }[] = [];
  const guard = createOverflowGuard({ model, baseMessageCount: 32, historyEndIndex: 31, tracePath: "t", signal: new AbortController().signal, onStage: (stage, fields) => void stages.push([stage, fields]) });
  const reply = await guard.stream(request, (given, trimmed) => {
    sent.push({ messages: given.messages, trimmed });
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "done", reason: "stop", message: fauxAssistantMessage("ok") });
    return stream;
  });
  expect((await reply.result()).stopReason).toBe("stop");
  expect(sent).toHaveLength(1);
  expect(estimateRequestTokens(sent[0]!.messages)).toBeLessThanOrEqual(hardLimitTokens(model)!);
  expect(textOf(sent[0]!.messages[1])).toStartWith("[history] Earlier lines (");
  expect(textOf(sent[0]!.messages.at(-1))).toBe("TRIGGER");
  expect(sent[0]!.trimmed).toHaveLength(1);
  expect(stages.map(([stage, fields]) => [stage, fields.level])).toEqual([["context_overflow_preflight", 3]]);

  // A send that throws an overflow (the shape of a synchronous provider refusal) is retried once, trimmed from the original.
  const wide = { ...model, contextWindow: 0 };
  let calls = 0;
  const retrying = createOverflowGuard({ model: wide, baseMessageCount: 32, historyEndIndex: 31, tracePath: "t", signal: new AbortController().signal, onStage: () => {} });
  const again = await retrying.stream(request, (given) => {
    calls += 1;
    if (calls === 1) throw new Error("prompt is too long");
    expect(textOf(given.messages[1])).toStartWith("[history]");
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "done", reason: "stop", message: fauxAssistantMessage("ok") });
    return stream;
  });
  expect((await again.result()).stopReason).toBe("stop");
  expect(calls).toBe(2);
});

/** A controller on the faux provider whose `streamSimple` is recorded; the tool counts its runs. */
const harness = (responses: AssistantMessage[], resultText: string) => {
  const faux = fauxProvider();
  const registry = createModels();
  registry.setProvider(faux.provider);
  const model = faux.getModel();
  faux.setResponses(responses);
  const requests: Message[][] = [];
  const models: Pick<Models, "getModel" | "streamSimple"> = {
    getModel: (provider, id) => registry.getModel(provider, id),
    streamSimple: (given, context, options) => {
      // pi's loop passes its live message list, which it extends after the call: keep what was sent.
      requests.push([...context.messages]);
      return registry.streamSimple(given, context, options);
    },
  };
  let runs = 0;
  const tools: TurnTools = {
    offered: () => [{ name: "lookup", description: "Looks up.", parameters: { type: "object", properties: {} } }],
    run: async () => {
      runs += 1;
      return { content: [{ type: "text", text: resultText }], isError: false };
    },
  };
  const stages: [string, Record<string, unknown>][] = [];
  const home = mkdtempSync(join(tmpdir(), "k-context-overflow-1-"));
  const controller = createController({
    context: { label: (conv: string) => conv,
      journal: { history: async () => [], others: async () => [], since: async () => [] },
      system: () => "SYSTEM",
      threads: () => [],
      tasksLine: async () => undefined,
      deferredLine: async () => undefined,
      timeZone: "UTC",
      now: () => 0,
    },
    tools: { forTurn: async () => tools },
    journal: { add: async () => 1 },
    controller: () => ({ provider: model.provider, model: model.id, thinking: "off" }),
    models,
    promptDir: home,
    now: () => 0,
    onStage: (stage, fields) => void stages.push([stage, fields ?? {}]),
  });
  const run = async () => {
    let said = "";
    for await (const delta of controller.talk({ conv: "telegram", seq: 7, text: "hi", signal: new AbortController().signal })) said += delta;
    return said;
  };
  const records = () => readdirSync(join(home, "logs")).flatMap((name) => readFileSync(join(home, "logs", name), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { trimmed?: string[] }));
  return { requests, runs: () => runs, stages, run, records, done: () => rmSync(home, { recursive: true, force: true }) };
};

// The faux provider reports a failed call as an `error` event after `start` (node_modules/@earendil-works/pi-ai/dist/providers/faux.js), as real pi-ai providers do.
const failed = (errorMessage: string) => fauxAssistantMessage([], { stopReason: "error", errorMessage });

test("round 2 refused for its length before output is trimmed and retried alone: the round-1 tool ran once and the record holds the trim", async () => {
  const h = harness([fauxAssistantMessage([fauxText("checking "), fauxToolCall("lookup", { q: 1 })], { stopReason: "toolUse" }), failed("context_length_exceeded"), fauxAssistantMessage("done")], "x".repeat(3_000));
  try {
    expect(await h.run()).toBe("checking done");
    expect(h.runs()).toBe(1);
    expect(h.requests).toHaveLength(3);
    expect(textOf(h.requests[1]!.at(-1))).toBe("x".repeat(3_000));
    expect(textOf(h.requests[2]!.at(-1))).toStartWith("[cleared tool result: call=");
    expect(h.stages.filter(([stage]) => stage === "context_overflow_retry").map(([, fields]) => [fields.round, fields.level])).toEqual([[2, 2]]);
    expect(h.records().filter((record) => record.trimmed !== undefined).map((record) => record.trimmed!.length)).toEqual([1]);
  } finally {
    h.done();
  }
});

test("an overflow nothing can shrink throws ContextOverflowError, and an ordinary 429 neither trims nor retries", async () => {
  const stuck = harness([failed("prompt is too long"), fauxAssistantMessage("never")], "");
  try {
    const error = await stuck.run().then(() => undefined, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(ContextOverflowError);
    expect(isTerminalOverflow(error)).toBe(true);
    expect(stuck.requests).toHaveLength(1);
  } finally {
    stuck.done();
  }
  const limited = harness([fauxAssistantMessage([fauxToolCall("lookup", { q: 1 })], { stopReason: "toolUse" }), failed("429 Too Many Requests: rate limit"), fauxAssistantMessage("never")], "x".repeat(3_000));
  try {
    const error = await limited.run().then(() => undefined, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(Error);
    expect(isTerminalOverflow(error)).toBe(false);
    expect((error as Error).message).toBe("429 Too Many Requests: rate limit");
    expect(limited.requests).toHaveLength(2);
    expect(limited.runs()).toBe(1);
    expect(limited.stages.some(([stage]) => stage.startsWith("context_overflow"))).toBe(false);
  } finally {
    limited.done();
  }
});

test("intake records a terminal overflow once and does not run the turn a second time", async () => {
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database);
    let attempts = 0;
    const intake = createIntake({
      journal,
      // eslint-disable-next-line require-yield
      talk: async function* () {
        attempts += 1;
        throw new ContextOverflowError("prompt is too long");
      },
    });
    const error = await (async () => {
      for await (const _ of intake.owner("telegram", "hi")) void _;
    })().then(() => undefined, (thrown: unknown) => thrown);
    expect(isTerminalOverflow(error)).toBe(true);
    expect(attempts).toBe(1);
    const kinds = (await db.database.all<{ kind: string }>("SELECT kind FROM ha_events ORDER BY seq")).map((row) => row.kind);
    expect(kinds).toEqual(["owner_said", "turn_failed"]);
  } finally {
    await db.close();
  }
});
