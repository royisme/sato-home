// A controller turn runs pi's agent loop until a round calls no tool, and no count of rounds ends it (k-agentloop-1); a failed response ends no segment and runs no tool; the mouth's optional hand-off reaches intake and the journal, and an accepted one leaves the next round with no tools (k-handoff-1); a round with text whose commands all took ends early (k-cmd-1); token counts hold cached prompt tokens too (d-cachecount-1); the voice pump's fields join owner words before the next request and leave the row to the pump (k-voicejoin-1); a chosen pair the registry lacks runs on the given fallback (k-provall-1); a brain turn's row counts its tool calls and names its trace, which never enters the history (k-turntrace-1); a long brain turn clears older large tool results to fixed placeholders that the prompt record holds (k-turnclear-1).
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { getCurrentTools, type Context, type ToolCall } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { Models, ModelsSimpleStreamOptions } from "@earendil-works/pi-ai/models";
import type { Receipt } from "../agent/task-commands";
import { saidText, type JournalRow } from "../coordinator/journal";
import type { TraceArchive, TraceTurn } from "../agent/turn-trace";
import { createController, sessionKey, type TurnInput } from "./turn";
import { handOffTools } from "./hand-off";
import type { CallResult, TurnTools } from "./tool-runtime";

/** A home for the prompt records a test's turns write; remove it with `rmSync(home, { recursive: true, force: true })`. */
const promptHome = () => mkdtempSync(join(tmpdir(), "d-ctlprompt-1-"));

/** The tool names a request offered, or undefined for none: pi's loop declares tools in the transcript, not in `context.tools`. */
const offeredNames = (context: Context): string[] | undefined => {
  const names = getCurrentTools(context.messages).map((tool) => tool.name);
  return names.length === 0 ? undefined : names;
};

test("a tool in nine rounds: no count ends the turn, onSegmentEnd comes before each round's calls, the text ends it", async () => {
  const faux = fauxProvider();
  const registry = createModels();
  registry.setProvider(faux.provider);
  const model = faux.getModel();
  const rounds = [1, 2, 3, 4, 5, 6, 7, 8, 9];
  faux.setResponses([
    ...rounds.map((round) => fauxAssistantMessage([fauxText(`r${round} `), fauxToolCall("lookup", { q: `q${round}` })], { stopReason: "toolUse" })),
    fauxAssistantMessage("the end"),
  ]);
  /** Per round: the tool names the model was offered, or undefined for none. */
  const offered: (string[] | undefined)[] = [];
  const models: Pick<Models, "getModel" | "streamSimple"> = {
    getModel: (provider, id) => registry.getModel(provider, id),
    streamSimple: (given, context, options) => {
      offered.push(offeredNames(context));
      return registry.streamSimple(given, context, options);
    },
  };
  const order: string[] = [];
  const tools: TurnTools = {
    offered: () => [{ name: "lookup", description: "Looks up.", parameters: { type: "object", properties: {} } }],
    run: async (call, callNumber) => {
      order.push(`run ${call.name} ${callNumber}`);
      return { content: [{ type: "text", text: "found" }], isError: false };
    },
  };
  const added: Omit<JournalRow, "at">[] = [];
  const stages: Record<string, unknown>[] = [];
  const home = promptHome();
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
    journal: {
      add: async (row) => {
        added.push(row);
        return 99;
      },
    },
    controller: () => ({ provider: model.provider, model: model.id, thinking: "off" }),
    models,
    promptDir: home,
    now: () => 0,
    onStage: (_stage, fields) => void stages.push(fields ?? {}),
  });
  let said = "";
  for await (const delta of controller.talk({
    conv: "telegram",
    seq: 7,
    text: "hi",
    signal: new AbortController().signal,
    onSegmentEnd: () => {
      order.push(`segment after "${said}"`);
    },
  })) said += delta;

  expect(offered).toEqual([...rounds, 10].map(() => ["lookup"]));
  expect(order).toEqual(rounds.flatMap((round) => [
    `segment after "${rounds.slice(0, round).map((done) => `r${done} `).join("")}"`,
    `run lookup ${round}`,
  ]));
  expect(said).toBe("r1 r2 r3 r4 r5 r6 r7 r8 r9 the end");
  expect(stages.map((fields) => [fields.round, fields.text_first, fields.tools])).toEqual([
    ...rounds.map((round) => [round, true, ["lookup"]]),
    [10, true, []],
  ]);
  expect(added).toEqual([
    { kind: "agent_said", conv: "telegram", payload: { reply_to: 7, full: "r1 r2 r3 r4 r5 r6 r7 r8 r9 the end", heard: "r1 r2 r3 r4 r5 r6 r7 r8 r9 the end", interrupted: false, mind: "brain", tool_calls: 9 } },
  ]);
  rmSync(home, { recursive: true, force: true });
});

test("the round's stage shows every prompt token's split (d-cachecount-1), and contextOf keeps the turn's reading (k-ctxview-1)", async () => {
  // A done message whose usage holds input 100, cacheRead 900 and cacheWrite 50: the
  // `controller_round` stage carries the three parts, so the cache's effect is a number in
  // gateway.log, and leaves the reading /context shows: first 1050, used 1060.
  const faux = fauxProvider();
  const registry = createModels();
  registry.setProvider(faux.provider);
  const model = faux.getModel();
  faux.setResponses([fauxAssistantMessage("done")]);
  const stages: Record<string, unknown>[] = [];
  const home = promptHome();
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
    tools: { forTurn: async () => ({ offered: () => [], run: async () => ({ content: [], isError: false }) }) },
    journal: { add: async () => 1 },
    controller: () => ({ provider: model.provider, model: model.id, thinking: "off" }),
    models: {
      getModel: (provider, id) => registry.getModel(provider, id),
      // The faux provider's events pass through, with the done message's usage replaced. The pump
      // promise cannot reject: the faux stream it drains is the one the turn would consume itself.
      streamSimple: (given, context, options) => {
        const stream = createAssistantMessageEventStream();
        void (async () => {
          for await (const event of registry.streamSimple(given, context, options)) {
            stream.push(
              event.type === "done"
                ? {
                    ...event,
                    message: {
                      ...event.message,
                      usage: {
                        input: 100,
                        output: 10,
                        cacheRead: 900,
                        cacheWrite: 50,
                        reasoning: 7,
                        totalTokens: 0,
                        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                      },
                    },
                  }
                : event,
            );
          }
        })();
        return stream;
      },
    },
    promptDir: home,
    now: () => 0,
    onStage: (_stage, fields) => void stages.push(fields ?? {}),
  });
  for await (const _ of controller.talk({ conv: "telegram", seq: 1, text: "hi", signal: new AbortController().signal })) {
    /* Consume the turn. */
  }
  // k-cachewindow-1: the round's stage also carries the reasoning tokens the provider counted.
  expect(stages).toMatchObject([{ input_tokens: 100, cache_read_tokens: 900, cache_write_tokens: 50, reasoning_tokens: 7 }]);
  const reading = controller.contextOf("telegram");
  expect(reading).toMatchObject({ at: 0, model: `${model.provider}/${model.id}`, first: 1050, used: 1060, cache: { read: 900, write: 50, uncached: 100 } });
  expect(reading?.window).toBe(model.contextWindow > 0 ? model.contextWindow : undefined);
  expect(reading!.parts.map((part) => [part.name, part.mark])).toEqual([
    ["system", "first"], ["conversation", "first"], ["now", "first"], ["trigger", "first"],
  ]);
  expect(controller.contextOf("self")).toBeUndefined();
  // A second turn with other owner words compares with the first: only the trigger changed.
  faux.setResponses([fauxAssistantMessage("done")]);
  for await (const _ of controller.talk({ conv: "telegram", seq: 2, text: "again", signal: new AbortController().signal })) {
    /* Consume the turn. */
  }
  expect(controller.contextOf("telegram")!.parts.map((part) => [part.name, part.mark])).toEqual([
    ["system", "same"], ["conversation", "same"], ["now", "same"], ["trigger", "changed"],
  ]);
  rmSync(home, { recursive: true, force: true });
});

test("a mouth turn neither writes nor is compared with the conversation's brain reading (d-ctxview-2)", async () => {
  // Proves the owner's rule on a two-mind conversation — the brain's reading replaces the speaker's:
  // the mouth's turn leaves the reading the brain wrote untouched, and the next brain turn compares
  // its parts with the brain's reading, not the mouth's (against the mouth's, the trigger would read same).
  const faux = fauxProvider();
  const registry = createModels();
  registry.setProvider(faux.provider);
  const model = faux.getModel();
  faux.setResponses([fauxAssistantMessage("done"), fauxAssistantMessage("done"), fauxAssistantMessage("done")]);
  let clock = 0;
  const home = promptHome();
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
    tools: { forTurn: async () => ({ offered: () => [], run: async () => ({ content: [], isError: false }) }) },
    journal: { add: async () => 1 },
    controller: () => ({ provider: model.provider, model: model.id, thinking: "off" }),
    models: {
      getModel: (provider, id) => registry.getModel(provider, id),
      // The faux provider's events pass through, with the done message's usage replaced, so every round counts.
      streamSimple: (given, context, options) => {
        const stream = createAssistantMessageEventStream();
        void (async () => {
          for await (const event of registry.streamSimple(given, context, options)) {
            stream.push(
              event.type === "done"
                ? {
                    ...event,
                    message: {
                      ...event.message,
                      usage: {
                        input: 100,
                        output: 10,
                        cacheRead: 900,
                        cacheWrite: 50,
                        reasoning: 7,
                        totalTokens: 0,
                        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                      },
                    },
                  }
                : event,
            );
          }
        })();
        return stream;
      },
    },
    promptDir: home,
    now: () => clock,
    onStage: () => {},
  });
  clock = 1;
  for await (const _ of controller.talk({ conv: "device", seq: 1, text: "a", signal: new AbortController().signal })) {
    /* Consume the turn. */
  }
  const brain = controller.contextOf("device");
  clock = 2;
  for await (const _ of controller.talk({
    conv: "device", seq: 2, text: "c", signal: new AbortController().signal, mouth: { woken: false },
  })) {
    /* Consume the turn. */
  }
  expect(controller.contextOf("device")).toEqual(brain);
  clock = 3;
  for await (const _ of controller.talk({ conv: "device", seq: 3, text: "c", signal: new AbortController().signal })) {
    /* Consume the turn. */
  }
  const reading = controller.contextOf("device");
  expect(reading?.at).toBe(3);
  expect(reading?.parts.map((part) => [part.name, part.mark])).toEqual([
    ["system", "same"], ["conversation", "same"], ["now", "same"], ["trigger", "changed"],
  ]);
  rmSync(home, { recursive: true, force: true });
});

test("two turns that differ only in context.speech send the same system prompt and the same tools (k-speechfacts-1)", async () => {
  // Proves the speech line lives in the last user message alone: the system text and the declared
  // tools are byte-equal across the two turns, so the provider's cached prefix never changes.
  const faux = fauxProvider();
  const registry = createModels();
  registry.setProvider(faux.provider);
  const model = faux.getModel();
  faux.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
  let speech = "SPEECH A";
  const systems: string[] = [];
  const tools: string[] = [];
  const lastUser: string[] = [];
  const home = promptHome();
  try {
    const controller = createController({
      context: { label: (conv: string) => conv,
        journal: { history: async () => [], others: async () => [], since: async () => [] },
        system: () => "SYSTEM",
        threads: () => [],
        tasksLine: async () => undefined,
        deferredLine: async () => undefined,
        speech: () => speech,
        timeZone: "UTC",
        now: () => 0,
      },
      tools: {
        forTurn: async () => ({
          offered: () => [{ name: "lookup", description: "Looks up.", parameters: { type: "object", properties: {} } }],
          run: async () => ({ content: [{ type: "text", text: "found" }], isError: false }),
        }),
      },
      journal: { add: async () => 1 },
      controller: () => ({ provider: model.provider, model: model.id, thinking: "off" }),
      models: {
        getModel: (provider, id) => registry.getModel(provider, id),
        streamSimple: (given, context, options) => {
          systems.push(JSON.stringify(context.messages[0]));
          tools.push(JSON.stringify(getCurrentTools(context.messages)));
          const last = context.messages.at(-1);
          lastUser.push(last === undefined ? "" : typeof last.content === "string" ? last.content : JSON.stringify(last.content));
          return registry.streamSimple(given, context, options);
        },
      },
      promptDir: home,
      now: () => 0,
      onStage: () => undefined,
    });
    for (const seq of [1, 2]) {
      if (seq === 2) speech = "SPEECH B";
      for await (const _ of controller.talk({ conv: "device", seq, text: "hi", signal: new AbortController().signal })) {
        /* Consume the turn. */
      }
    }
    expect(systems).toHaveLength(2);
    expect(systems[1]).toBe(systems[0]);
    expect(tools[1]).toBe(tools[0]);
    expect(lastUser[0]).toContain("SPEECH A");
    expect(lastUser[1]).toContain("SPEECH B");
    expect(lastUser[1]!.replace("SPEECH B", "SPEECH A")).toBe(lastUser[0]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("the options of round 1 carry an onPayload that asks a MiniMax model for split reasoning (s-think-2)", async () => {
  // Proves the turn asks for the reasoning in its own field: the options of round 1 hold an
  // `onPayload` that adds `reasoning_split: true` to a MiniMax chat-completions payload and
  // returns undefined for any other model, which keeps the payload pi-ai built as it is.
  const faux = fauxProvider();
  const registry = createModels();
  registry.setProvider(faux.provider);
  const model = faux.getModel();
  faux.setResponses([fauxAssistantMessage("ok")]);
  let round1: ModelsSimpleStreamOptions | undefined;
  const home = promptHome();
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
    tools: { forTurn: async () => ({ offered: () => [], run: async () => ({ content: [], isError: false }) }) },
    journal: { add: async () => 1 },
    controller: () => ({ provider: model.provider, model: model.id, thinking: "off" }),
    models: {
      getModel: (provider, id) => registry.getModel(provider, id),
      streamSimple: (given, context, options) => {
        round1 ??= options;
        return registry.streamSimple(given, context, options);
      },
    },
    promptDir: home,
    now: () => 0,
    onStage: () => undefined,
  });
  for await (const _ of controller.talk({ conv: "telegram", seq: 1, text: "hi", signal: new AbortController().signal })) {
    /* Consume the turn. */
  }
  // A MiniMax chat-completions model of the same catalog shape, as pi-ai hands the model to `onPayload`.
  const minimax = { ...model, provider: "minimax-cn", id: "minimax-cn/MiniMax-M3", api: "openai-completions" };
  expect(round1?.onPayload?.({ a: 1 }, minimax)).toEqual({ a: 1, reasoning_split: true });
  expect(round1?.onPayload?.({ a: 1 }, model)).toBeUndefined();
  rmSync(home, { recursive: true, force: true });
});

/**
 * One scripted turn whose round 1 holds `text` (when given) and one `start_task` call that answers
 * `receipt`; round 2, if it runs, writes "more". Returns the rounds the model was called for and the
 * words the turn said.
 */
const commandTurn = async (text: string | undefined, receipt: Receipt) => {
  const faux = fauxProvider();
  const registry = createModels();
  registry.setProvider(faux.provider);
  const model = faux.getModel();
  const call = fauxToolCall("start_task", { objective: "download the book", constraints: [], acceptance: [] });
  faux.setResponses([
    fauxAssistantMessage(text === undefined ? [call] : [fauxText(text), call], { stopReason: "toolUse" }),
    fauxAssistantMessage("more"),
  ]);
  let rounds = 0;
  const home = promptHome();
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
    tools: {
      forTurn: async () => ({
        offered: () => [{ name: "start_task", description: "Starts.", parameters: { type: "object", properties: {} } }],
        run: async () => ({ content: [{ type: "text", text: `${receipt}: task t-1` }], isError: false, receipt }),
      }),
    },
    journal: { add: async () => 1 },
    controller: () => ({ provider: model.provider, model: model.id, thinking: "off" }),
    models: {
      getModel: (provider, id) => registry.getModel(provider, id),
      streamSimple: (given, context, options) => {
        rounds += 1;
        return registry.streamSimple(given, context, options);
      },
    },
    promptDir: home,
    now: () => 0,
    onStage: () => undefined,
  });
  let said = "";
  for await (const delta of controller.talk({ conv: "telegram", seq: 1, text: "hi", signal: new AbortController().signal })) said += delta;
  rmSync(home, { recursive: true, force: true });
  return { rounds, said };
};

test("text plus an applied start_task ends the turn after round 1", async () => {
  expect(await commandTurn("on it", "applied")).toEqual({ rounds: 1, said: "on it" });
});

test("text plus an accepted command ends the turn after round 1", async () => {
  expect(await commandTurn("on it", "accepted")).toEqual({ rounds: 1, said: "on it" });
});

test("text plus a refused start_task runs round 2", async () => {
  expect(await commandTurn("on it", "refused")).toEqual({ rounds: 2, said: "on itmore" });
});

test("no text plus an applied start_task runs round 2", async () => {
  expect(await commandTurn(undefined, "applied")).toEqual({ rounds: 2, said: "more" });
});

test("a self turn asks controller(\"self\") for its model, a telegram turn controller(\"telegram\") (k-self-1)", async () => {
  const asked: string[] = [];
  const home = promptHome();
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
    tools: { forTurn: async () => ({ offered: () => [], run: async () => ({ content: [], isError: false }) }) },
    journal: { add: async () => 1 },
    controller: (conv) => {
      asked.push(conv);
      return { provider: "absent", model: `${conv}-model`, thinking: "off" };
    },
    // No model in the catalog: the turn stops right after it asked which model to use.
    models: { getModel: () => undefined, streamSimple: () => { throw new Error("no model is called"); } },
    promptDir: home,
    now: () => 0,
    onStage: () => undefined,
  });
  for (const conv of ["self", "telegram"] as const) {
    const turn = controller.talk({ conv, seq: 1, text: "[wake]", signal: new AbortController().signal });
    await expect((async () => { for await (const _ of turn) { /* Consume. */ } })()).rejects.toThrow(`${conv}-model`);
  }
  expect(asked).toEqual(["self", "telegram"]);
  rmSync(home, { recursive: true, force: true });
});

test("each round's request is in the prompt record: a tool round then a text round write the telegram prompt and two ndjson lines (d-ctlprompt-1)", async () => {
  // Proves rule K8 for the controller turn: the record holds the system text, an offered tool's
  // name and the trigger's text in `latest-controller-telegram.md`, one ndjson line per round.
  const faux = fauxProvider();
  const registry = createModels();
  registry.setProvider(faux.provider);
  const model = faux.getModel();
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("lookup", { q: "book" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("done"),
  ]);
  const home = promptHome();
  try {
    const controller = createController({
      context: { label: (conv: string) => conv,
        journal: { history: async () => [], others: async () => [], since: async () => [] },
        system: () => "SYSTEM TEXT",
        threads: () => [],
        tasksLine: async () => undefined,
        deferredLine: async () => undefined,
        timeZone: "UTC",
        now: () => 0,
      },
      tools: {
        forTurn: async () => ({
          offered: () => [{ name: "lookup", description: "Looks up.", parameters: { type: "object", properties: {} } }],
          run: async () => ({ content: [{ type: "text", text: "found" }], isError: false }),
        }),
      },
      journal: { add: async () => 1 },
      controller: () => ({ provider: model.provider, model: model.id, thinking: "off" }),
      models: {
        getModel: (provider, id) => registry.getModel(provider, id),
        streamSimple: (given, context, options) => registry.streamSimple(given, context, options),
      },
      promptDir: home,
      now: () => 0,
      onStage: () => undefined,
    });
    let said = "";
    for await (const delta of controller.talk({ conv: "telegram", seq: 3, text: "find my book", signal: new AbortController().signal })) said += delta;
    expect(said).toBe("done");
    const latest = readFileSync(join(home, "prompts", "latest-controller-telegram.md"), "utf8");
    expect(latest).toContain("SYSTEM TEXT");
    expect(latest).toContain("lookup");
    expect(latest).toContain("find my book");
    const logs = readdirSync(join(home, "logs"));
    expect(logs).toHaveLength(1);
    const lines = readFileSync(join(home, "logs", logs[0]), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { kind: string; history: number });
    expect(lines).toHaveLength(2);
    expect(lines.map((line) => line.kind)).toEqual(["controller-telegram", "controller-telegram"]);
    expect(lines.map((line) => line.history)).toEqual([0, 0]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a self turn's record lands in latest-controller-self.md (d-ctlprompt-1)", async () => {
  // Proves the record's kind follows the conversation: `self` gets its own latest prompt file.
  const faux = fauxProvider();
  const registry = createModels();
  registry.setProvider(faux.provider);
  const model = faux.getModel();
  faux.setResponses([fauxAssistantMessage("ok")]);
  const home = promptHome();
  try {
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
      tools: { forTurn: async () => ({ offered: () => [], run: async () => ({ content: [], isError: false }) }) },
      journal: { add: async () => 1 },
      controller: () => ({ provider: model.provider, model: model.id, thinking: "off" }),
      models: {
        getModel: (provider, id) => registry.getModel(provider, id),
        streamSimple: (given, context, options) => registry.streamSimple(given, context, options),
      },
      promptDir: home,
      now: () => 0,
      onStage: () => undefined,
    });
    for await (const _ of controller.talk({ conv: "self", seq: 1, text: "[wake]", signal: new AbortController().signal })) {
      /* Consume the turn. */
    }
    expect(readFileSync(join(home, "prompts", "latest-controller-self.md"), "utf8")).toContain("[wake]");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

/** One turn of either mind (k-mind-1) on a scripted model: what it asked for, was offered, wrote and recorded. */
const mindTurn = async (mouth: TurnInput["mouth"], replies: ReturnType<typeof fauxAssistantMessage>[], conv: TurnInput["conv"] = "telegram") => {
  const faux = fauxProvider();
  const registry = createModels();
  registry.setProvider(faux.provider);
  const model = faux.getModel();
  faux.setResponses(replies);
  const minds: string[] = [];
  const gotModels: string[] = [];
  const offered: (string[] | undefined)[] = [];
  const prompts: string[] = [];
  /** Per round: the session key and tool choice the request carried (k-cachewindow-1). */
  const requested: { sessionId?: string; toolChoice?: unknown }[] = [];
  let forTurn = 0;
  const added: Omit<JournalRow, "at">[] = [];
  const stages: Record<string, unknown>[] = [];
  const home = promptHome();
  try {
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
      tools: {
        forTurn: async () => {
          forTurn += 1;
          return {
            offered: () => [{ name: "lookup", description: "Looks up.", parameters: { type: "object", properties: {} } }],
            run: async () => ({ content: [{ type: "text", text: "found" }], isError: false }),
          };
        },
      },
      journal: { add: async (row) => { added.push(row); return 1; } },
      controller: (_conv, mind) => {
        minds.push(mind);
        return { provider: model.provider, model: `${mind}-model`, thinking: "off" };
      },
      models: {
        // Both minds' names resolve to the one scripted model; the asked name shows which mind's model was read.
        getModel: (provider, id) => { gotModels.push(id); return registry.getModel(provider, model.id); },
        streamSimple: (given, context, options) => {
          offered.push(offeredNames(context));
          prompts.push(JSON.stringify(context.messages));
          requested.push({
            ...(options?.sessionId === undefined ? {} : { sessionId: options.sessionId }),
            ...(options?.toolChoice === undefined ? {} : { toolChoice: options.toolChoice }),
          });
          return registry.streamSimple(given, context, options);
        },
      },
      promptDir: home,
      now: () => 0,
      onStage: (stage, fields) => { if (stage === "controller_round") stages.push(fields ?? {}); },
    });
    let said = "";
    for await (const delta of controller.talk({ conv, seq: 4, text: "hi", signal: new AbortController().signal, ...(mouth === undefined ? {} : { mouth }) })) said += delta;
    const logs = readdirSync(join(home, "logs"));
    const records = readFileSync(join(home, "logs", logs[0]!), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { kind: string; chars: { tools: Record<string, number> } });
    const kinds = records.map((record) => record.kind);
    return { said, minds, gotModels, offered, prompts, requested, forTurn, added, stages, kinds, recordedTools: records.map((record) => Object.keys(record.chars.tools)) };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
};

test("a mouth turn whose brain is woken declares the hand-off tool but may not call it, runs on the mouth model and writes mind mouth", async () => {
  // k-cachewindow-1: the tool is declared on every mouth request, so the request carries toolChoice "none" instead of leaving the tool out.
  const turn = await mindTurn({ woken: true, thinkingSince: 0 }, [fauxAssistantMessage("我想想啊")]);
  expect(turn.said).toBe("我想想啊");
  expect(turn.minds).toEqual(["mouth"]);
  expect(turn.gotModels).toEqual(["mouth-model"]);
  expect(turn.forTurn).toBe(0);
  expect(turn.offered).toEqual([["hand_to_brain"]]);
  expect(turn.requested).toEqual([{ sessionId: sessionKey("telegram", "mouth"), toolChoice: "none" }]);
  expect(turn.kinds).toEqual(["mouth-telegram"]);
  expect(turn.stages.map((fields) => [fields.mind, fields.round])).toEqual([["mouth", 1]]);
  expect(turn.added).toEqual([{ kind: "agent_said", conv: "telegram", payload: { reply_to: 4, full: "我想想啊", heard: "我想想啊", interrupted: false, mind: "mouth" } }]);
});

test("a device reply with words before [SILENT] keeps the full text as heard (d-silentheard-1)", async () => {
  const full = "好。[SILENT]";
  const turn = await mindTurn({ woken: true, thinkingSince: 0 }, [fauxAssistantMessage(full)], "device");
  expect(turn.added).toEqual([{ kind: "agent_said", conv: "device", payload: { reply_to: 4, full, heard: full, interrupted: false, mind: "mouth" } }]);
});

test("a device reply starting with [SILENT] records nothing as heard and preserves its full text (d-silentheard-1)", async () => {
  const full = "[SILENT]\n\n我在";
  const turn = await mindTurn({ woken: true, thinkingSince: 0 }, [fauxAssistantMessage(full)], "device");
  expect(turn.added).toEqual([{ kind: "agent_said", conv: "device", payload: { reply_to: 4, full, heard: "", interrupted: false, mind: "mouth" } }]);
});

test("a telegram reply starting with [SILENT] keeps the full text as heard (d-silentheard-1)", async () => {
  const full = "[SILENT]\n\n我在";
  const turn = await mindTurn({ woken: true, thinkingSince: 0 }, [fauxAssistantMessage(full)], "telegram");
  expect(turn.added).toEqual([{ kind: "agent_said", conv: "telegram", payload: { reply_to: 4, full, heard: full, interrupted: false, mind: "mouth" } }]);
});

test("text then a mouth hand-off ends after one call and records the note and offered tool (k-handoff-1)", async () => {
  const notes: (string | undefined)[] = [];
  const turn = await mindTurn({ woken: false, handOff: (note) => { notes.push(note); } }, [
    fauxAssistantMessage([fauxText("acknowledged"), fauxToolCall("hand_to_brain", { note: "check the current state" })], { stopReason: "toolUse" }),
  ]);
  expect(turn.said).toBe("acknowledged");
  expect(turn.forTurn).toBe(0);
  expect(turn.offered).toEqual([["hand_to_brain"]]);
  // A mouth that may hand off carries no tool choice.
  expect(turn.requested).toEqual([{ sessionId: sessionKey("telegram", "mouth") }]);
  expect(turn.recordedTools).toEqual([["hand_to_brain"]]);
  expect(notes).toEqual(["check the current state"]);
  expect(turn.added).toEqual([{ kind: "agent_said", conv: "telegram", payload: {
    reply_to: 4, full: "acknowledged", heard: "acknowledged", interrupted: false, mind: "mouth", handed: true, note: "check the current state",
  } }]);
});

test("an accepted silent mouth hand-off leaves the second round with the tool declared and forbidden, for its words (k-handoff-1, k-cachewindow-1)", async () => {
  const notes: (string | undefined)[] = [];
  const turn = await mindTurn({ woken: false, handOff: (note) => { notes.push(note); } }, [
    fauxAssistantMessage([fauxToolCall("hand_to_brain", {})], { stopReason: "toolUse" }),
    fauxAssistantMessage("acknowledged"),
  ]);
  expect(turn.said).toBe("acknowledged");
  // k-cachewindow-1: the second round declares the same tool and forbids the call.
  expect(turn.offered).toEqual([["hand_to_brain"], ["hand_to_brain"]]);
  expect(turn.requested).toEqual([{ sessionId: sessionKey("telegram", "mouth") }, { sessionId: sessionKey("telegram", "mouth"), toolChoice: "none" }]);
  expect(turn.recordedTools).toEqual([["hand_to_brain"], ["hand_to_brain"]]);
  expect(notes).toEqual([undefined]);
  expect(turn.added[0]!.payload).toEqual({ reply_to: 4, full: "acknowledged", heard: "acknowledged", interrupted: false, mind: "mouth", handed: true });
});

test("a refused hand-off keeps the tool; the accepted one after it leaves the next round with the tool forbidden (k-agentloop-1, k-cachewindow-1)", async () => {
  const notes: (string | undefined)[] = [];
  const turn = await mindTurn({ woken: false, handOff: (note) => { notes.push(note); } }, [
    fauxAssistantMessage([fauxToolCall("hand_to_brain", { note: "n".repeat(501) })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxToolCall("hand_to_brain", {})], { stopReason: "toolUse" }),
    fauxAssistantMessage("acknowledged"),
  ]);
  // k-cachewindow-1: the third round still declares the tool, with toolChoice "none".
  expect(turn.offered).toEqual([["hand_to_brain"], ["hand_to_brain"], ["hand_to_brain"]]);
  expect(turn.requested.map((request) => request.toolChoice)).toEqual([undefined, undefined, "none"]);
  expect(notes).toEqual([undefined]);
  expect(turn.said).toBe("acknowledged");
  expect(turn.added[0]!.payload).toEqual({ reply_to: 4, full: "acknowledged", heard: "acknowledged", interrupted: false, mind: "mouth", handed: true });
});

test("a mouth retry records an earlier hand-off without letting the tool be called (k-handoff-1, k-cachewindow-1)", async () => {
  for (const handed of [{}, { note: "check the current state" }]) {
    const turn = await mindTurn({ woken: true, handed }, [fauxAssistantMessage("reply")]);
    // k-cachewindow-1: declared and forbidden, not left out.
    expect(turn.offered).toEqual([["hand_to_brain"]]);
    expect(turn.requested).toEqual([{ sessionId: sessionKey("telegram", "mouth"), toolChoice: "none" }]);
    expect(turn.recordedTools).toEqual([["hand_to_brain"]]);
    expect(turn.forTurn).toBe(0);
    expect(turn.added[0]!.payload).toEqual({
      reply_to: 4, full: "reply", heard: "reply", interrupted: false, mind: "mouth", handed: true, ...handed,
    });
  }
});

test("the hand-off tool accepts optional notes up to 500 characters and refuses invalid calls without waking (k-handoff-1)", async () => {
  const notes: (string | undefined)[] = [];
  const tools = handOffTools((note) => { notes.push(note); });
  expect(tools.offered().map((tool) => tool.name)).toEqual(["hand_to_brain"]);
  const accepted: CallResult = { content: [{ type: "text", text: "accepted: your brain gets these words when this reply ends" }], isError: false, receipt: "accepted" };
  expect(await tools.run(fauxToolCall("hand_to_brain", {}), 1)).toEqual(accepted);
  expect(await tools.run(fauxToolCall("hand_to_brain", { note: "n".repeat(500) }), 2)).toEqual(accepted);
  expect((await tools.run(fauxToolCall("hand_to_brain", { note: "n".repeat(501) }), 3)).isError).toBe(true);
  expect((await tools.run(fauxToolCall("start_task", {}), 4)).isError).toBe(true);
  expect(notes).toEqual([undefined, "n".repeat(500)]);
});

test("a wake turn runs on the brain model with its tools and writes mind brain", async () => {
  const turn = await mindTurn(undefined, [
    fauxAssistantMessage([fauxToolCall("lookup", { q: "rain" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("明天下午下雨"),
  ]);
  expect(turn.minds).toEqual(["brain"]);
  expect(turn.gotModels).toEqual(["brain-model"]);
  expect(turn.forTurn).toBe(1);
  expect(turn.offered).toEqual([["lookup"], ["lookup"]]);
  expect(turn.kinds).toEqual(["controller-telegram", "controller-telegram"]);
  expect(turn.stages.map((fields) => fields.mind)).toEqual(["brain", "brain"]);
  expect(turn.added).toEqual([{ kind: "agent_said", conv: "telegram", payload: { reply_to: 4, full: "明天下午下雨", heard: "明天下午下雨", interrupted: false, mind: "brain", tool_calls: 1 } }]);
});

test("sessionKey is ASCII for any conversation name, stable, and differs by mind and by conversation (k-cachewindow-1)", () => {
  // Purpose: a Chinese thread name must give a key that a request header accepts.
  for (const mind of ["mouth", "brain"] as const) {
    const key = sessionKey("thread:闲聊", mind);
    expect(key).toMatch(/^(mouth|brain)-[0-9a-f]{16}$/);
    expect(key.startsWith(`${mind}-`)).toBe(true);
    expect(() => new Headers({ "x-client-request-id": key })).not.toThrow();
    expect(sessionKey("thread:闲聊", mind)).toBe(key);
  }
  expect(sessionKey("device", "mouth")).not.toBe(sessionKey("device", "brain"));
  expect(sessionKey("device", "brain")).not.toBe(sessionKey("telegram", "brain"));
});

test("every request carries one session key per conversation and mind, and a brain round forbids no tool (k-cachewindow-1)", async () => {
  const brain = await mindTurn(undefined, [fauxAssistantMessage([fauxToolCall("lookup", {})], { stopReason: "toolUse" }), fauxAssistantMessage("ok")]);
  expect(brain.requested).toEqual([{ sessionId: sessionKey("telegram", "brain") }, { sessionId: sessionKey("telegram", "brain") }]);
  const mouth = await mindTurn({ woken: false, handOff: () => undefined }, [fauxAssistantMessage("ok")]);
  expect(mouth.requested).toEqual([{ sessionId: sessionKey("telegram", "mouth") }]);
});

test("a hand_to_brain call while the tool is forbidden runs nothing and hands nothing off (k-cachewindow-1)", async () => {
  // The brain already gets these words: the tool is declared with toolChoice "none", and a call the model makes anyway returns an error result.
  const woken = await mindTurn({ woken: true }, [
    fauxAssistantMessage([fauxToolCall("hand_to_brain", { note: "again" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("ok"),
  ]);
  expect(woken.requested.map((request) => request.toolChoice)).toEqual(["none", "none"]);
  expect(woken.added[0]!.payload).toEqual({ reply_to: 4, full: "ok", heard: "ok", interrupted: false, mind: "mouth" });
  // After an accepted hand-off, a second call is refused and the hand-off callback runs once.
  const notes: (string | undefined)[] = [];
  const twice = await mindTurn({ woken: false, handOff: (note) => { notes.push(note); } }, [
    fauxAssistantMessage([fauxToolCall("hand_to_brain", { note: "first" })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxToolCall("hand_to_brain", { note: "second" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("ok"),
  ]);
  expect(notes).toEqual(["first"]);
  expect(twice.added[0]!.payload).toMatchObject({ handed: true, note: "first" });
});

test("a telegram owner turn is a brain turn with its tools and enqueues no think row", async () => {
  // Purpose (k-mind-1 item 1, owner: "同意，嘴巴只给语音，Telegram 不要"): a turn with no mouth, as intake gives telegram, is the brain's with its tools and no mind line; intake's test shows it enqueues no think row.
  const turn = await mindTurn(undefined, [fauxAssistantMessage("好")]);
  expect(turn.minds).toEqual(["brain"]);
  expect(turn.forTurn).toBe(1);
  expect(turn.offered).toEqual([["lookup"]]);
  expect(turn.prompts.some((prompt) => prompt.includes("[mind]"))).toBe(false);
  // The mouth's prompt on the same helper does carry it, so the check above can fail.
  expect((await mindTurn({ woken: true }, [fauxAssistantMessage("嗯")])).prompts.some((prompt) => prompt.includes("[mind]"))).toBe(true);
});

test("the controller turn neither yields nor keeps a tool call that a mouth wrote as text (d-toolmarkup-1)", async () => {
  // The controller turn neither yields nor keeps a tool call that a mouth wrote as text.
  const faux = fauxProvider();
  const registry = createModels();
  registry.setProvider(faux.provider);
  const model = faux.getModel();
  const message = fauxAssistantMessage("好的。<tool_call>{}");
  const added: Omit<JournalRow, "at">[] = [];
  const stages: Record<string, unknown>[] = [];
  const home = promptHome();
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
    tools: { forTurn: async () => { throw new Error("a mouth turn asks for no tools"); } },
    journal: { add: async (row) => { added.push(row); return 1; } },
    controller: () => ({ provider: model.provider, model: model.id, thinking: "off" }),
    models: {
      getModel: (provider, id) => registry.getModel(provider, id),
      // The deltas split as a provider sends them: a `start` first (pi forwards a delta only after it,
      // `pi-agent-core/dist/agent-loop.js:288-311`), then the marker arrives in two pieces.
      streamSimple: () => {
        const stream = createAssistantMessageEventStream();
        stream.push({ type: "start", partial: message });
        stream.push({ type: "text_delta", contentIndex: 0, delta: "好的。<tool", partial: message });
        stream.push({ type: "text_delta", contentIndex: 0, delta: "_call>{}", partial: message });
        stream.push({ type: "done", reason: "stop", message });
        return stream;
      },
    },
    promptDir: home,
    now: () => 0,
    onStage: (stage, fields) => { if (stage === "tool_markup_dropped") stages.push(fields ?? {}); },
  });
  let said = "";
  for await (const delta of controller.talk({
    conv: "telegram",
    seq: 4,
    text: "hi",
    signal: new AbortController().signal,
    mouth: { woken: true },
  })) said += delta;
  expect(said).toBe("好的。");
  expect(added).toEqual([
    { kind: "agent_said", conv: "telegram", payload: { reply_to: 4, full: "好的。", heard: "好的。", interrupted: false, mind: "mouth" } },
  ]);
  expect(stages).toEqual([{ conv: "telegram", seq: 4, mind: "mouth", round: 1, chars: 13 }]);
  rmSync(home, { recursive: true, force: true });
});

/**
 * One brain turn on a scripted stream that fails after the text "part", as pi-ai's providers fail: the
 * `error` event carries a message with `stopReason: "error"` and the content streamed so far, a begun
 * tool call included (`pi-ai/dist/api/openai-completions.js:211,293-316,480-496`). With `withToolCall`
 * the stream also begins a call of the offered `lookup`.
 */
const failedTurn = async (withToolCall: boolean) => {
  const faux = fauxProvider();
  const model = faux.getModel();
  const call = { type: "toolCall" as const, id: "c1", name: "lookup", arguments: {} };
  const message = {
    ...fauxAssistantMessage(withToolCall ? [fauxText("part"), call] : [fauxText("part")], { stopReason: "error" }),
    api: model.api, provider: model.provider, model: model.id, errorMessage: "the provider dropped the connection",
  };
  const runs: number[] = [];
  let segments = 0;
  const added: Omit<JournalRow, "at">[] = [];
  const home = promptHome();
  try {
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
      tools: {
        forTurn: async () => ({
          offered: () => [{ name: "lookup", description: "Looks up.", parameters: { type: "object", properties: {} } }],
          run: async (_call, callNumber) => { runs.push(callNumber); return { content: [{ type: "text", text: "found" }], isError: false }; },
        }),
      },
      journal: { add: async (row) => { added.push(row); return 1; } },
      controller: () => ({ provider: model.provider, model: model.id, thinking: "off" }),
      models: {
        getModel: () => model,
        streamSimple: () => {
          const stream = createAssistantMessageEventStream();
          stream.push({ type: "start", partial: { ...message, content: [] } });
          stream.push({ type: "text_delta", contentIndex: 0, delta: "part", partial: { ...message, content: [fauxText("part")] } });
          if (withToolCall) stream.push({ type: "toolcall_start", contentIndex: 1, partial: message });
          stream.push({ type: "error", reason: "error", error: message });
          return stream;
        },
      },
      promptDir: home,
      now: () => 0,
      onStage: () => undefined,
    });
    const said: string[] = [];
    let thrown: unknown;
    try {
      for await (const delta of controller.talk({ conv: "telegram", seq: 5, text: "hi", signal: new AbortController().signal, onSegmentEnd: () => { segments += 1; } })) said.push(delta);
    } catch (error) {
      thrown = error;
    }
    return { said, thrown, segments, runs, added };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
};

test("a model call that fails after its text yields the text, then throws the model's error and writes no row", async () => {
  const turn = await failedTurn(false);
  expect(turn.said).toEqual(["part"]);
  expect(turn.thrown instanceof Error && turn.thrown.message).toBe("the provider dropped the connection");
  expect(turn.added).toEqual([]);
});

test("a failed response that had begun a tool call ends no segment and runs no tool (k-agentloop-1)", async () => {
  const turn = await failedTurn(true);
  expect(turn.said).toEqual(["part"]);
  expect(turn.thrown instanceof Error && turn.thrown.message).toBe("the provider dropped the connection");
  expect(turn.segments).toBe(0);
  expect(turn.runs).toEqual([]);
  expect(turn.added).toEqual([]);
});

test("a tool's prepareArguments repairs the arguments before pi validates them, and tools.run gets the repaired call (k-agentloop-1)", async () => {
  const faux = fauxProvider();
  const registry = createModels();
  registry.setProvider(faux.provider);
  const model = faux.getModel();
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("patch", { edits: "[{\"oldText\":\"a\",\"newText\":\"b\"}]" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("patched"),
  ]);
  const ran: ToolCall[] = [];
  const requests: Context[] = [];
  const home = promptHome();
  try {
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
      tools: {
        forTurn: async () => ({
          offered: () => [{
            name: "patch",
            description: "Patches.",
            parameters: { type: "object", properties: { edits: { type: "array", items: { type: "object" } } }, required: ["edits"] },
            // As pi-durable's `edit` does (`pi-durable/dist/tools/edit.js:29-55`): `edits` sent as a JSON string becomes an array.
            prepareArguments: (args: unknown) => {
              if (typeof args !== "object" || args === null || !("edits" in args) || typeof args.edits !== "string") return args;
              return { ...args, edits: JSON.parse(args.edits) as unknown };
            },
          }],
          run: async (call) => { ran.push(call); return { content: [{ type: "text", text: "done" }], isError: false }; },
        }),
      },
      journal: { add: async () => 1 },
      controller: () => ({ provider: model.provider, model: model.id, thinking: "off" }),
      models: {
        getModel: (provider, id) => registry.getModel(provider, id),
        streamSimple: (given, context, options) => {
          requests.push(context);
          return registry.streamSimple(given, context, options);
        },
      },
      promptDir: home,
      now: () => 0,
      onStage: () => undefined,
    });
    for await (const _ of controller.talk({ conv: "telegram", seq: 6, text: "fix it", signal: new AbortController().signal })) {
      /* Consume the turn. */
    }
    expect(ran).toHaveLength(1);
    expect(ran[0]!.arguments.edits).toEqual([{ oldText: "a", newText: "b" }]);
    const results = requests[1]!.messages.filter((message) => message.role === "toolResult");
    expect(results.map((result) => result.isError)).toEqual([false]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a reader that breaks after the first text of a two-delta reply still gets the turn's round stage within 1000 ms (k-turnabort-1)", async () => {
  // Purpose: a caller that stops reading at the `yield` (voice's barge-in) ends the turn cleanly: its
  // round's `controller_round` line still comes, because the texts it will never take are settled.
  const faux = fauxProvider();
  const registry = createModels();
  registry.setProvider(faux.provider);
  const model = faux.getModel();
  const message = fauxAssistantMessage("first second");
  const stages: Record<string, unknown>[] = [];
  const home = promptHome();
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
    tools: { forTurn: async () => ({ offered: () => [], run: async () => ({ content: [], isError: false }) }) },
    journal: { add: async () => 1 },
    controller: () => ({ provider: model.provider, model: model.id, thinking: "off" }),
    models: {
      getModel: (provider, id) => registry.getModel(provider, id),
      // Two texts, as a provider streams them: the reader takes the first and stops.
      streamSimple: () => {
        const stream = createAssistantMessageEventStream();
        stream.push({ type: "start", partial: { ...message, content: [] } });
        stream.push({ type: "text_delta", contentIndex: 0, delta: "first", partial: message });
        stream.push({ type: "text_delta", contentIndex: 0, delta: " second", partial: message });
        stream.push({ type: "done", reason: "stop", message });
        return stream;
      },
    },
    promptDir: home,
    now: () => 0,
    onStage: (stage, fields) => { if (stage === "controller_round") stages.push(fields ?? {}); },
  });
  try {
    const said: string[] = [];
    const reading = (async () => {
      for await (const delta of controller.talk({ conv: "telegram", seq: 2, text: "hi", signal: new AbortController().signal })) {
        said.push(delta);
        break;
      }
    })();
    for (let waited = 0; stages.length === 0 && waited < 1000; waited += 5) await Bun.sleep(5);
    await reading;
    expect(said).toEqual(["first"]);
    expect(stages).toEqual([expect.objectContaining({ conv: "telegram", seq: 2, mind: "brain", round: 1 })]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a round whose tool aborts the turn's signal makes one request, not two (k-turnabort-1)", async () => {
  // Purpose: a turn cut during a tool asks for nothing more, so the model is not billed for a round
  // whose words have no reader.
  const faux = fauxProvider();
  const registry = createModels();
  registry.setProvider(faux.provider);
  const model = faux.getModel();
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("lookup", { q: "book" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("more"),
  ]);
  const abort = new AbortController();
  let requests = 0;
  const home = promptHome();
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
    tools: {
      forTurn: async () => ({
        offered: () => [{ name: "lookup", description: "Looks up.", parameters: { type: "object", properties: {} } }],
        // The cut arrives while the tool runs, as a barge-in does.
        run: async () => {
          abort.abort();
          return { content: [{ type: "text", text: "found" }], isError: false };
        },
      }),
    },
    journal: { add: async () => 1 },
    controller: () => ({ provider: model.provider, model: model.id, thinking: "off" }),
    models: {
      getModel: (provider, id) => registry.getModel(provider, id),
      streamSimple: (given, context, options) => {
        requests += 1;
        return registry.streamSimple(given, context, options);
      },
    },
    promptDir: home,
    now: () => 0,
    onStage: () => undefined,
  });
  try {
    for await (const _ of controller.talk({ conv: "telegram", seq: 8, text: "hi", signal: abort.signal })) {
      /* Consume the turn. */
    }
    expect(requests).toBe(1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

/** A brain turn with the voice pump's three fields (k-voicejoin-1): each request's messages, the order of tool runs, joins and requests, and the rows. */
const joinTurn = async (replies: ReturnType<typeof fauxAssistantMessage>[], fields: (log: string[]) => Pick<TurnInput, "onToolBegin" | "joined" | "onJoin">) => {
  const faux = fauxProvider();
  const registry = createModels();
  registry.setProvider(faux.provider);
  const model = faux.getModel();
  faux.setResponses(replies);
  const log: string[] = [];
  const requests: Context["messages"][] = [];
  const added: Omit<JournalRow, "at">[] = [];
  const home = promptHome();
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
    tools: {
      forTurn: async () => ({
        offered: () => [{ name: "lookup", description: "Looks up.", parameters: { type: "object", properties: {} } }],
        run: async (_call, callNumber) => {
          log.push(`run ${callNumber}`);
          return { content: [{ type: "text", text: "found" }], isError: false };
        },
      }),
    },
    journal: { add: async (row) => { added.push(row); return 1; } },
    controller: () => ({ provider: model.provider, model: model.id, thinking: "off" }),
    models: {
      getModel: (provider, id) => registry.getModel(provider, id),
      streamSimple: (given, context, options) => {
        requests.push([...context.messages]);
        log.push(`request ${requests.length}`);
        return registry.streamSimple(given, context, options);
      },
    },
    promptDir: home,
    now: () => 0,
    onStage: () => undefined,
  });
  let said = "";
  try {
    for await (const delta of controller.talk({ conv: "device", seq: 5, text: "first words", signal: new AbortController().signal, ...fields(log) })) said += delta;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
  return { log, requests, added, said };
};

test("a message joined after round 1's tools ran is round 2's last user message, tag line first, and onJoin comes before that request (k-voicejoin-1)", async () => {
  let given = false;
  const { log, requests } = await joinTurn(
    [fauxAssistantMessage([fauxText("A"), fauxToolCall("lookup", {})], { stopReason: "toolUse" }), fauxAssistantMessage("reply")],
    (log) => ({
      joined: async () => {
        if (given || !log.includes("run 1")) return [];
        given = true;
        return [{ seq: 9, text: "second words", tag: "[device] tag" }];
      },
      onJoin: (seqs) => void log.push(`join ${seqs.join(",")}`),
    }),
  );
  expect(log).toEqual(["request 1", "run 1", "join 9", "request 2"]);
  const last = requests[1]!.at(-1)!;
  expect(last.role).toBe("user");
  expect(last.role === "user" ? last.content : undefined).toBe("[device] tag\nsecond words");
});

test("onToolBegin is called once for a turn of two tool rounds, at its first toolcall_start (k-voicejoin-1)", async () => {
  const { log } = await joinTurn(
    [
      fauxAssistantMessage([fauxText("A"), fauxToolCall("lookup", {})], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("lookup", {})], { stopReason: "toolUse" }),
      fauxAssistantMessage("done"),
    ],
    (log) => ({ onToolBegin: () => void log.push("begin"), joined: async () => [] }),
  );
  expect(log).toEqual(["request 1", "begin", "run 1", "request 2", "run 2", "request 3"]);
});

test("with joined given the turn writes no agent_said row, and a joined that rejects joins nothing while the turn goes on (k-voicejoin-1)", async () => {
  const joins: number[][] = [];
  const { added, said, requests } = await joinTurn(
    [fauxAssistantMessage([fauxText("A "), fauxToolCall("lookup", {})], { stopReason: "toolUse" }), fauxAssistantMessage("B")],
    () => ({ joined: async () => { throw new Error("scripted take failure"); }, onJoin: (seqs) => void joins.push(seqs) }),
  );
  expect(said).toBe("A B");
  expect(added).toEqual([]);
  expect(joins).toEqual([]);
  expect(requests).toHaveLength(2);
  expect(requests[1]!.filter((message) => message.role === "user")).toHaveLength(1);
});

test("a bot's turn asks for its model and system text by identity, runs on its own session key, writes its row with speaker, names the bot in its stage and record, and keeps no /context reading (k-bot-1)", async () => {
  // Purpose: prove the identity reaches every per-turn seam of the controller turn, and a butler turn keeps today's key and reading.
  const faux = fauxProvider();
  const registry = createModels();
  registry.setProvider(faux.provider);
  const model = faux.getModel();
  const conv = "thread:法语" as const;
  const asked: unknown[] = [];
  const toolTurns: (string | undefined)[] = [];
  const rows: Omit<JournalRow, "at">[] = [];
  const sessions: (string | undefined)[] = [];
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  const home = promptHome();
  try {
    const controller = createController({
      context: { label: (conv: string) => conv,
        journal: { history: async () => [], others: async () => [], since: async () => [] },
        system: (given, identity) => { asked.push(["system", given, identity]); return "SYSTEM"; },
        threads: () => [],
        tasksLine: async () => undefined,
        deferredLine: async () => undefined,
        timeZone: "UTC",
        now: () => 0,
      },
      tools: { forTurn: async (_conv, _seq, _signal, identity) => {
        toolTurns.push(identity);
        return { offered: () => [], run: async () => ({ content: [], isError: false }) };
      } },
      journal: { add: async (row) => { rows.push(row); return rows.length; } },
      controller: (given, mind, identity) => {
        asked.push(["controller", given, mind, identity]);
        return { provider: model.provider, model: model.id, thinking: "off" };
      },
      models: {
        getModel: (provider, id) => registry.getModel(provider, id),
        // The done message carries a provider count, so a brain turn would keep a reading.
        streamSimple: (given, context, options) => {
          sessions.push(options?.sessionId);
          const stream = createAssistantMessageEventStream();
          void (async () => {
            for await (const event of registry.streamSimple(given, context, options)) {
              stream.push(event.type === "done"
                ? { ...event, message: { ...event.message, usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } }
                : event);
            }
          })();
          return stream;
        },
      },
      promptDir: home,
      now: () => 0,
      onStage: (stage, fields) => void stages.push({ stage, fields }),
    });
    faux.setResponses([fauxAssistantMessage("salut")]);
    for await (const _ of controller.talk({ conv, seq: 4, text: "早", identity: "a", signal: new AbortController().signal })) { /* Consume. */ }
    expect(asked).toEqual([["controller", conv, "brain", "a"], ["system", conv, "a"]]);
    expect(sessions).toEqual(["brain-db45587230065c1f"]);
    expect(sessionKey(conv, "brain", "a")).toBe("brain-db45587230065c1f");
    expect(rows).toEqual([{ kind: "agent_said", conv, payload: { reply_to: 4, full: "salut", heard: "salut", interrupted: false, mind: "brain", speaker: "a", tool_calls: 0 } }]);
    expect(stages.find((entry) => entry.stage === "controller_round")?.fields).toMatchObject({ conv, mind: "brain", bot: "a" });
    expect(readFileSync(join(home, "prompts", `latest-controller-${conv}-a.md`), "utf8")).toContain("早");
    expect(controller.contextOf(conv)).toBeUndefined();
    // The butler's turn: today's key, a row with no speaker, no bot in its stage, and the reading /context shows.
    faux.setResponses([fauxAssistantMessage("bonjour")]);
    for await (const _ of controller.talk({ conv, seq: 4, text: "早", signal: new AbortController().signal })) { /* Consume. */ }
    expect(sessions[1]).toBe("brain-83a31eee1465700d");
    expect(sessionKey(conv, "brain")).toBe("brain-83a31eee1465700d");
    expect(rows[1]!.payload).not.toHaveProperty("speaker");
    expect(stages.filter((entry) => entry.stage === "controller_round")[1]?.fields).not.toHaveProperty("bot");
    expect(controller.contextOf(conv)).toBeDefined();
    // The tools of each turn are told who calls them, so two bots' call ids differ (evo-0a).
    expect(toolTurns).toEqual(["a", undefined]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("sessionKey with no identity is today's key for self, telegram and a thread (k-bot-1, acceptance 9)", () => {
  // Purpose: prove a live turn's upstream session key does not change: literals of sha256(conv), cut to 16 hex.
  expect(sessionKey("telegram", "brain")).toBe("brain-3f40462915a3e602");
  expect(sessionKey("self", "brain")).toBe("brain-06c604b332b386b6");
  expect(sessionKey("thread:法语", "brain")).toBe("brain-83a31eee1465700d");
});

test("k: a chosen pair the registry lacks runs on the fallback at its own thinking with one controller_model_missing; a missing or absent fallback throws (k-provall-1)", async () => {
  // Proves a model or block that pi's file dropped never fails a turn while the fallback is in the registry.
  const faux = fauxProvider();
  const registry = createModels();
  registry.setProvider(faux.provider);
  const model = faux.getModel();
  faux.setResponses([fauxAssistantMessage("on the default")]);
  const sent: { id: string; reasoning: unknown }[] = [];
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  const home = promptHome();
  const build = (fallback?: { provider: string; model: string; thinking: string }) => createController({
    context: { label: (conv: string) => conv,
      journal: { history: async () => [], others: async () => [], since: async () => [] },
      system: () => "SYSTEM",
      threads: () => [],
      tasksLine: async () => undefined,
      deferredLine: async () => undefined,
      timeZone: "UTC",
      now: () => 0,
    },
    tools: { forTurn: async () => ({ offered: () => [], run: async () => ({ content: [], isError: false }) }) },
    journal: { add: async () => 1 },
    controller: () => ({ provider: "gone", model: "dropped", thinking: "high" }),
    models: {
      getModel: (provider, id) => registry.getModel(provider, id),
      streamSimple: (given, context, options) => {
        sent.push({ id: given.id, reasoning: options?.reasoning });
        return registry.streamSimple(given, context, options);
      },
    },
    ...(fallback === undefined ? {} : { fallback }),
    promptDir: home,
    now: () => 0,
    onStage: (stage, fields) => { stages.push({ stage, ...(fields === undefined ? {} : { fields }) }); },
  });
  const consume = async (controller: ReturnType<typeof createController>) => {
    let said = "";
    for await (const part of controller.talk({ conv: "telegram", seq: 1, text: "hi", signal: new AbortController().signal })) said += part;
    return said;
  };
  expect(await consume(build({ provider: model.provider, model: model.id, thinking: "low" }))).toBe("on the default");
  expect(sent).toEqual([{ id: model.id, reasoning: "low" }]);
  expect(stages.filter((one) => one.stage === "controller_model_missing")).toEqual([
    { stage: "controller_model_missing", fields: { mind: "brain", provider: "gone", model: "dropped" } },
  ]);
  await expect(consume(build({ provider: "gone", model: "also", thinking: "low" }))).rejects.toThrow("gone/also");
  await expect(consume(build())).rejects.toThrow("gone/dropped");
  expect(sent).toHaveLength(1);
  rmSync(home, { recursive: true, force: true });
});

/** One brain turn with a trace archive (k-turntrace-1): what the archive got, the rows and the stages, in order. */
const tracedTurn = async (replies: ReturnType<typeof fauxAssistantMessage>[], archive: (log: string[]) => TraceArchive, conv: TurnInput["conv"] = "telegram") => {
  const faux = fauxProvider();
  const registry = createModels();
  registry.setProvider(faux.provider);
  const model = faux.getModel();
  faux.setResponses(replies);
  const log: string[] = [];
  const added: Omit<JournalRow, "at">[] = [];
  const stages: string[] = [];
  const home = promptHome();
  try {
    const controller = createController({
      context: { label: (given: string) => given,
        journal: { history: async () => [], others: async () => [], since: async () => [] },
        system: () => "SYSTEM", threads: () => [], tasksLine: async () => undefined, deferredLine: async () => undefined, timeZone: "UTC", now: () => 0,
      },
      tools: { forTurn: async () => ({
        offered: () => [{ name: "lookup", description: "Looks up.", parameters: { type: "object", properties: {} } }],
        run: async (call) => (call.arguments as { q?: string }).q === "bad"
          ? { content: [{ type: "text", text: "no such place" }], isError: true }
          : { content: [{ type: "text", text: "found" }], isError: false },
      }) },
      journal: { add: async (row) => { log.push("row"); added.push(row); return 1; } },
      controller: () => ({ provider: model.provider, model: model.id, thinking: "off" }),
      models: { getModel: (provider, id) => registry.getModel(provider, id), streamSimple: (given, context, options) => registry.streamSimple(given, context, options) },
      promptDir: home, trace: archive(log), now: () => 0,
      onStage: (stage) => void stages.push(stage),
    });
    for await (const _ of controller.talk({ conv, seq: 4, text: "hi", signal: new AbortController().signal })) { /* Consume the turn. */ }
    return { log, added, stages };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
};

test("a brain turn's tool calls reach the archive, its row carries tool_calls and trace, and saidText stays its text (k-turntrace-1)", async () => {
  const saved: TraceTurn[] = [];
  const turn = await tracedTurn([
    fauxAssistantMessage([fauxToolCall("lookup", { q: "bad" })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxToolCall("lookup", { q: "rain" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("rain tomorrow"),
  ], (log) => ({
    save: async (given) => { log.push("save"); saved.push(given); return { relPath: "turns/telegram/4.jsonl", absPath: "/x", calls: 2, errors: 1, recoveredTools: ["lookup"] }; },
    saved: async () => void log.push("saved"),
  }));
  expect(turn.log).toEqual(["save", "row", "saved"]);
  expect(saved[0]!.records.map((record) => [record.round, record.tool, record.args, record.result, record.resultChars, record.isError])).toEqual([
    [1, "lookup", JSON.stringify({ q: "bad" }), "no such place", 13, true],
    [2, "lookup", JSON.stringify({ q: "rain" }), "found", 5, false],
  ]);
  const row = turn.added[0]!;
  expect(row.payload).toEqual({ reply_to: 4, full: "rain tomorrow", heard: "rain tomorrow", interrupted: false, mind: "brain", tool_calls: 2, trace: "turns/telegram/4.jsonl" });
  expect(saidText({ kind: "agent_said", payload: row.payload })).toBe("rain tomorrow");
});

test("a brain turn with no tool call writes no trace and counts 0; a failing archive never fails the turn (k-turntrace-1, E3)", async () => {
  let saves = 0;
  const quiet = await tracedTurn([fauxAssistantMessage("hello")], () => ({ save: async () => { saves += 1; return undefined; } }));
  expect(saves).toBe(0);
  expect(quiet.added[0]!.payload).toEqual({ reply_to: 4, full: "hello", heard: "hello", interrupted: false, mind: "brain", tool_calls: 0 });
  const broken = await tracedTurn([
    fauxAssistantMessage([fauxToolCall("lookup", { q: "rain" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("done"),
  ], () => ({ save: async () => { throw new Error("disk full"); } }), "self");
  expect(broken.added[0]!.payload).toEqual({ reply_to: 4, full: "done", heard: "done", interrupted: false, mind: "brain", tool_calls: 1 });
  expect(broken.stages).toContain("turn_trace_failed");
});

test("a long brain turn clears older large tool results before later rounds, sends the same placeholder each round, logs tool_result_chars and records the placeholders (k-turnclear-1, K8)", async () => {
  // Proves the clearer runs through prepareNextTurn: five 20,000-char results pass the trigger at round 5, the oldest
  // becomes one placeholder naming its call and trace, it stays byte-identical in round 6, and the prompt record holds it.
  const faux = fauxProvider();
  const registry = createModels();
  registry.setProvider(faux.provider);
  const model = faux.getModel();
  const rounds = [1, 2, 3, 4, 5];
  faux.setResponses([
    ...rounds.map((round) => fauxAssistantMessage([fauxToolCall("lookup", { q: `q${round}` })], { stopReason: "toolUse" })),
    fauxAssistantMessage("the end"),
  ]);
  const requests: Context["messages"][] = [];
  const stages: Record<string, unknown>[] = [];
  const home = promptHome();
  try {
    const controller = createController({
      context: { label: (conv: string) => conv,
        journal: { history: async () => [], others: async () => [], since: async () => [] },
        system: () => "SYSTEM", threads: () => [], tasksLine: async () => undefined, deferredLine: async () => undefined, timeZone: "UTC", now: () => 0,
      },
      tools: { forTurn: async () => ({
        offered: () => [{ name: "lookup", description: "Looks up.", parameters: { type: "object", properties: {} } }],
        run: async () => ({ content: [{ type: "text", text: "r".repeat(20_000) }], isError: false }),
      }) },
      journal: { add: async () => 1 },
      controller: () => ({ provider: model.provider, model: model.id, thinking: "off" }),
      models: {
        getModel: (provider, id) => registry.getModel(provider, id),
        streamSimple: (given, context, options) => {
          requests.push(JSON.parse(JSON.stringify(context.messages)) as Context["messages"]);
          return registry.streamSimple(given, context, options);
        },
      },
      promptDir: home, now: () => 0,
      onStage: (stage, fields) => { if (stage === "controller_round") stages.push(fields ?? {}); },
    });
    for await (const _ of controller.talk({ conv: "telegram", seq: 5, text: "dig", signal: new AbortController().signal })) { /* Consume the turn. */ }
    const resultTexts = (messages: Context["messages"]) => messages.flatMap((message) => message.role === "toolResult"
      ? [{ id: message.toolCallId, text: message.content.map((block) => (block.type === "text" ? block.text : "")).join("") }] : []);
    expect(requests).toHaveLength(6);
    expect(resultTexts(requests[3]!).map((one) => one.text.length)).toEqual([20_000, 20_000, 20_000]);
    const fifth = resultTexts(requests[4]!);
    const placeholder = `[cleared tool result: call=${fifth[0]!.id}, tool=lookup, chars=20000, trace=turns/telegram/5.jsonl]`;
    expect(fifth.map((one) => one.text)).toEqual([placeholder, ...Array(3).fill("r".repeat(20_000))]);
    const sixth = resultTexts(requests[5]!);
    expect(sixth[0]!.text).toBe(placeholder);
    expect(sixth[1]!.text).toBe(`[cleared tool result: call=${sixth[1]!.id}, tool=lookup, chars=20000, trace=turns/telegram/5.jsonl]`);
    expect(sixth.slice(2).map((one) => one.text.length)).toEqual([20_000, 20_000, 20_000]);
    // Rounds 1-4 send no placeholder; the record's ndjson lines carry the placeholders from round 5 on.
    expect(stages.map((fields) => fields.tool_result_chars)).toEqual([0, 20_000, 40_000, 60_000, 60_000 + placeholder.length, 60_000 + placeholder.length + sixth[1]!.text.length]);
    expect(stages.map((fields) => fields.cleared_results)).toEqual([undefined, undefined, undefined, undefined, 1, 2]);
    const logs = readdirSync(join(home, "logs"));
    const lines = readFileSync(join(home, "logs", logs[0]!), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { cleared?: string[] });
    expect(lines.map((line) => line.cleared?.length)).toEqual([undefined, undefined, undefined, undefined, 1, 2]);
    expect(lines[5]!.cleared).toEqual([placeholder, sixth[1]!.text]);
    const latest = readFileSync(join(home, "prompts", "latest-controller-telegram.md"), "utf8");
    expect(latest).toContain(`# Cleared Tool Results\n\n${placeholder}\n${sixth[1]!.text}\n`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("the controller_round line names the model, its output tokens and the response's own time, not the reader's wait (k-roundspeed-1)", async () => {
  // A scripted response of five pieces, 20 ms apart, with a `done` message timestamped at its end so pi-ai's
  // AssistantMessageEventStream times it (`pi-ai/dist/utils/event-stream.js:88-118`). A reader that waits 200 ms before
  // taking each piece stretches the turn past a second, while the response's own clock stops near 100 ms at `done`.
  const faux = fauxProvider();
  const registry = createModels();
  registry.setProvider(faux.provider);
  const model = faux.getModel();
  const pieces = ["alpha", "beta", "gamma", "delta", "epsilon"];
  const text = pieces.join("");
  const streamed: string[] = [];
  const stages: Record<string, unknown>[] = [];
  const home = promptHome();
  const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  try {
    const controller = createController({
      context: { label: (conv: string) => conv,
        journal: { history: async () => [], others: async () => [], since: async () => [] },
        system: () => "SYSTEM", threads: () => [], tasksLine: async () => undefined, deferredLine: async () => undefined, timeZone: "UTC", now: () => 0,
      },
      tools: { forTurn: async () => ({ offered: () => [], run: async () => ({ content: [], isError: false }) }) },
      journal: { add: async () => 1 },
      controller: () => ({ provider: model.provider, model: model.id, thinking: "off" }),
      models: {
        getModel: () => model,
        streamSimple: () => {
          const stream = createAssistantMessageEventStream();
          const partial = fauxAssistantMessage(text);
          void (async () => {
            stream.push({ type: "start", partial: { ...partial, content: [] } });
            for (const piece of pieces) {
              await wait(20);
              stream.push({ type: "text_delta", contentIndex: 0, delta: piece, partial });
            }
            stream.push({
              type: "done",
              reason: "stop",
              message: {
                ...fauxAssistantMessage(text, { timestamp: Date.now() }),
                api: model.api,
                provider: model.provider,
                model: model.id,
                usage: { input: 0, output: 17, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
              },
            });
          })();
          return stream;
        },
      },
      promptDir: home,
      now: () => 0,
      onStage: (stage, fields) => { if (stage === "controller_round") stages.push(fields ?? {}); },
    });
    const start = performance.now();
    for await (const delta of controller.talk({ conv: "telegram", seq: 8, text: "hi", signal: new AbortController().signal })) {
      streamed.push(delta);
      await wait(200);
    }
    const readerMs = performance.now() - start;
    expect(streamed.join("")).toBe(text);
    expect(stages).toHaveLength(1);
    const round = stages[0]!;
    expect(round.model).toBe(`${model.provider}/${model.id}`);
    expect(round.output_tokens).toBe(17);
    const durationMs = round.duration_ms;
    expect(typeof durationMs).toBe("number");
    expect(Number(durationMs)).toBeGreaterThanOrEqual(80);
    expect(Number(durationMs)).toBeLessThan(600);
    expect(readerMs).toBeGreaterThanOrEqual(1000);
    expect(Number(durationMs)).toBeLessThan(readerMs / 2);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a controller_round line leaves out duration_ms when pi-ai gives the message none (k-roundspeed-1)", async () => {
  const faux = fauxProvider();
  const registry = createModels();
  registry.setProvider(faux.provider);
  const model = faux.getModel();
  const stages: Record<string, unknown>[] = [];
  const home = promptHome();
  try {
    const controller = createController({
      context: { label: (conv: string) => conv,
        journal: { history: async () => [], others: async () => [], since: async () => [] },
        system: () => "SYSTEM", threads: () => [], tasksLine: async () => undefined, deferredLine: async () => undefined, timeZone: "UTC", now: () => 0,
      },
      tools: { forTurn: async () => ({ offered: () => [], run: async () => ({ content: [], isError: false }) }) },
      journal: { add: async () => 1 },
      controller: () => ({ provider: model.provider, model: model.id, thinking: "off" }),
      models: {
        getModel: () => model,
        streamSimple: () => {
          const stream = createAssistantMessageEventStream();
          // A timestamp older than the stream leaves the message untimed (`pi-ai/dist/utils/event-stream.js:115`).
          const message = {
            ...fauxAssistantMessage("done", { timestamp: 0 }),
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: { input: 0, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          };
          stream.push({ type: "start", partial: { ...message, content: [] } });
          stream.push({ type: "text_delta", contentIndex: 0, delta: "done", partial: message });
          stream.push({ type: "done", reason: "stop", message });
          return stream;
        },
      },
      promptDir: home,
      now: () => 0,
      onStage: (stage, fields) => { if (stage === "controller_round") stages.push(fields ?? {}); },
    });
    for await (const _ of controller.talk({ conv: "telegram", seq: 9, text: "hi", signal: new AbortController().signal })) { /* Consume the turn. */ }
    expect(stages).toHaveLength(1);
    expect(stages[0]).toMatchObject({ model: `${model.provider}/${model.id}`, output_tokens: 4 });
    expect(stages[0]).not.toHaveProperty("duration_ms");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
