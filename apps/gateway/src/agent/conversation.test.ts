// The conversation's lifecycle: reopening a storage, the rotation past the context soft limit, and
// the persona configure/reset pair (conversation.ts).
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import {
  createRegistry,
  defineExtension,
  defineTool,
  MemoryStorage,
} from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { openDb } from "../db/open";
import type { Notification } from "../types";
import { estimateTokens, openConversation } from "./conversation";
import { collect, longTurn, rotationOf, setup, smallLimit } from "./conversation-fixture";
import { reportInput } from "./conversation-prompts";

test("reopening the same storage resumes the conversation", async () => {
  const directory = mkdtempSync(join(tmpdir(), "homeagent-conversation-"));
  try {
    const path = join(directory, "homeagent.sqlite");
    const first = setup();
    const firstDb = await openDb(path);
    const firstConversation = await openConversation({
      storage: await SqliteStorage.open(firstDb.database),
      models: first.models,
      registry: createRegistry(),
      agent: first.agent,
    });
    first.faux.setResponses([fauxAssistantMessage("first answer")]);
    expect(await collect(firstConversation.submit("first turn"))).toBe("first answer");
    await firstConversation.close();

    const second = setup();
    const secondDb = await openDb(path);
    const secondConversation = await openConversation({
      storage: await SqliteStorage.open(secondDb.database),
      models: second.models,
      registry: createRegistry(),
      agent: second.agent,
    });
    secondConversation.resume();
    second.faux.setResponses([
      (context) =>
        fauxAssistantMessage(context.messages.length > 2 ? "second with history" : "second alone"),
    ]);
    expect(await collect(secondConversation.submit("second turn"))).toBe("second with history");
    await secondConversation.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});


// Rotation: the owner keeps one conversation, the host swaps the context under it past a soft limit.

test("the estimate counts every message, text by its characters", () => {
  expect(estimateTokens([])).toBe(0);
  expect(estimateTokens([{ content: "four" }])).toBe(2);
  expect(estimateTokens([{ content: [{ type: "text", text: "four" }] }])).toBe(2);
  // A tool call carries no text, so its JSON is what a request pays for; it errs high on purpose.
  expect(estimateTokens([{ content: [{ type: "toolCall", name: "start_task" }] }])).toBeGreaterThan(2);
});


test("under the soft limit the conversation keeps its one context", async () => {
  const { faux, models, agent } = setup();
  const conversation = await openConversation({
    storage: new MemoryStorage(),
    models,
    registry: createRegistry(),
    agent,
    ...rotationOf(40000),
  });
  let second = "";
  faux.setResponses([
    fauxAssistantMessage("first answer"),
    (transcript) => {
      second = JSON.stringify(transcript.messages);
      return fauxAssistantMessage("second answer");
    },
  ]);

  expect(await collect(conversation.submit("first turn"))).toBe("first answer");
  expect(await collect(conversation.submit("second turn"))).toBe("second answer");
  // No handoff turn: the two owner turns were the only model calls, and nothing was dropped.
  expect(faux.state.callCount).toBe(2);
  expect(second).toContain("first answer");
  await conversation.close();
});

test("over the limit: one handoff turn, a reset, and the next turn reads the handoff", async () => {
  const { faux, models, agent } = setup();
  const conversation = await openConversation({
    storage: new MemoryStorage(),
    models,
    registry: createRegistry(),
    agent,
    ...rotationOf(smallLimit),
  });
  let seen = "";
  faux.setResponses([
    fauxAssistantMessage("first answer"),
    fauxAssistantMessage("The owner is fixing the build; the last check passed."),
    (transcript) => {
      seen = JSON.stringify(transcript.messages);
      return fauxAssistantMessage("second answer");
    },
  ]);

  expect(await collect(conversation.submit(longTurn))).toBe("first answer");
  expect(await collect(conversation.submit("second turn"))).toBe("second answer");
  // Exactly one handoff turn: turn, handoff, turn.
  expect(faux.state.callCount).toBe(3);
  // The new context carries the handoff and not the history it replaced.
  expect(seen).toContain("The owner is fixing the build");
  expect(seen).not.toContain("first answer");
  await conversation.close();
});

test("the host's note is appended to the handoff the new context carries", async () => {
  const { faux, models, agent } = setup();
  const conversation = await openConversation({
    storage: new MemoryStorage(),
    models,
    registry: createRegistry(),
    agent,
    ...rotationOf(smallLimit, async () => "- task t-1: running"),
  });
  let seen = "";
  faux.setResponses([
    fauxAssistantMessage("first answer"),
    fauxAssistantMessage("The owner is fixing the build."),
    (transcript) => {
      seen = JSON.stringify(transcript.messages);
      return fauxAssistantMessage("second answer");
    },
  ]);

  await collect(conversation.submit(longTurn));
  expect(await collect(conversation.submit("second turn"))).toBe("second answer");
  expect(seen).toContain("The owner is fixing the build.");
  expect(seen).toContain("- task t-1: running");
  await conversation.close();
});

test("a failed handoff keeps the old context", async () => {
  const { faux, models, agent } = setup();
  const conversation = await openConversation({
    storage: new MemoryStorage(),
    models,
    registry: createRegistry(),
    agent,
    ...rotationOf(smallLimit),
  });
  let seen = "";
  faux.setResponses([
    fauxAssistantMessage("first answer"),
    fauxAssistantMessage("", { stopReason: "error", errorMessage: "the handoff call failed" }),
    (transcript) => {
      seen = JSON.stringify(transcript.messages);
      return fauxAssistantMessage("second answer");
    },
  ]);

  expect(await collect(conversation.submit(longTurn))).toBe("first answer");
  // The handoff turn failed on its own: the owner's next turn is not an error.
  expect(await collect(conversation.submit("second turn"))).toBe("second answer");
  expect(seen).toContain("first answer");
  expect(seen).not.toContain("the handoff call failed");
  await conversation.close();
});

test("an empty handoff keeps the old context", async () => {
  const { faux, models, agent } = setup();
  const conversation = await openConversation({
    storage: new MemoryStorage(),
    models,
    registry: createRegistry(),
    agent,
    ...rotationOf(smallLimit),
  });
  let seen = "";
  faux.setResponses([
    fauxAssistantMessage("first answer"),
    fauxAssistantMessage("   "),
    (transcript) => {
      seen = JSON.stringify(transcript.messages);
      return fauxAssistantMessage("second answer");
    },
  ]);

  expect(await collect(conversation.submit(longTurn))).toBe("first answer");
  expect(await collect(conversation.submit("second turn"))).toBe("second answer");
  expect(seen).toContain("first answer");
  await conversation.close();
});

test("an owner turn issued during a rotation waits for it and reads the reset context", async () => {
  // A slow handoff turn keeps the rotation in progress while the next owner turn arrives.
  const { faux, models, agent } = setup(5);
  const conversation = await openConversation({
    storage: new MemoryStorage(),
    models,
    registry: createRegistry(),
    agent,
    ...rotationOf(smallLimit),
  });
  let seen = "";
  faux.setResponses([
    fauxAssistantMessage("first answer"),
    fauxAssistantMessage("The owner is fixing the build and the check is still running."),
    (transcript) => {
      seen = JSON.stringify(transcript.messages);
      return fauxAssistantMessage("second answer");
    },
  ]);

  expect(await collect(conversation.submit(longTurn))).toBe("first answer");
  // Issued while the handoff turn is still streaming: it must not land between handoff and reset.
  expect(await collect(conversation.submit("second turn"))).toBe("second answer");
  expect(seen).toContain("The owner is fixing the build");
  expect(seen).not.toContain("first answer");
  await conversation.close();
});

test("an abort during a rotation cancels the handoff turn and keeps the context", async () => {
  // Slow tokens keep the handoff turn in flight long enough for the abort to reach it.
  const { faux, models, agent } = setup(2);
  const conversation = await openConversation({
    storage: new MemoryStorage(),
    models,
    registry: createRegistry(),
    agent,
    ...rotationOf(smallLimit),
  });
  let seen = "";
  const reply = (transcript: { messages: readonly unknown[] }) => {
    const json = JSON.stringify(transcript.messages);
    if (json.includes("[handoff]")) {
      return fauxAssistantMessage("The owner is fixing the build and the check is still running.");
    }
    seen = json;
    return fauxAssistantMessage("second answer");
  };
  faux.setResponses([fauxAssistantMessage("first answer"), reply, reply, reply]);

  expect(await collect(conversation.submit(longTurn))).toBe("first answer");
  await conversation.abort();
  expect(await collect(conversation.submit("second turn"))).toBe("second answer");
  // No reset without a whole handoff: the history the abort interrupted is still there.
  expect(seen).toContain("first answer");
  expect(seen).not.toContain("The owner is fixing the build");
  await conversation.close();
});

test("a rotation waits for a turn that is queued behind a running stream", async () => {
  const { faux, models, agent } = setup(20);
  const conversation = await openConversation({
    storage: new MemoryStorage(),
    models,
    registry: createRegistry(),
    agent,
    ...rotationOf(smallLimit),
  });
  let seen = "";
  faux.setResponses([
    fauxAssistantMessage("the first answer keeps talking for a while so the next turn queues up"),
    fauxAssistantMessage("second answer"),
    fauxAssistantMessage("The owner is fixing the build."),
    (transcript) => {
      seen = JSON.stringify(transcript.messages);
      return fauxAssistantMessage("third answer");
    },
    fauxAssistantMessage("unused"),
  ]);

  const first = collect(conversation.submit(longTurn));
  // Admitted while the first reply still streams: the handoff turn must not take its place.
  expect(await collect(conversation.submit("second turn"))).toBe("second answer");
  await first;
  // Only now, with both turns done, does the rotation run.
  expect(await collect(conversation.submit("third turn"))).toBe("third answer");
  expect(seen).toContain("The owner is fixing the build.");
  await conversation.close();
});

// p-a: the persona text is installed with `configure` (the root keeps its opening agent), and
// `reset` is the owner asking for a fresh conversation with nothing carried over.

test("configure replaces the instructions the following request carries", async () => {
  const { faux, models, agent } = setup();
  const conversation = await openConversation({
    storage: new MemoryStorage(),
    models,
    registry: createRegistry(),
    agent: { ...agent, instructions: "the opening prefix" },
  });
  expect(await conversation.instructions()).toBe("the opening prefix");

  await conversation.configure("## SOUL\n\nbe direct");
  expect(await conversation.instructions()).toBe("## SOUL\n\nbe direct");

  // The turn after the change still runs, on the new instructions.
  faux.setResponses([fauxAssistantMessage("ready")]);
  expect(await collect(conversation.submit("hello"))).toBe("ready");
  expect(await conversation.instructions()).toBe("## SOUL\n\nbe direct");
  await conversation.close();
});

test("reset starts a fresh context: the next turn sees no earlier history", async () => {
  const { faux, models, agent } = setup();
  const conversation = await openConversation({
    storage: new MemoryStorage(),
    models,
    registry: createRegistry(),
    agent,
  });
  let seen = "";
  faux.setResponses([
    fauxAssistantMessage("the first answer"),
    (transcript) => {
      seen = JSON.stringify(transcript.messages);
      return fauxAssistantMessage("the second answer");
    },
  ]);

  expect(await collect(conversation.submit("the first turn"))).toBe("the first answer");
  await conversation.reset();
  expect(await collect(conversation.submit("the second turn"))).toBe("the second answer");
  // A reset carries no handoff, unlike a rotation: the old turn is gone entirely.
  expect(seen).not.toContain("the first answer");
  expect(seen).not.toContain("the first turn");
  expect(seen).toContain("the second turn");
  await conversation.close();
});

test("a reset asked for inside a turn lands at the boundary and does not deadlock", async () => {
  const { faux, models, agent } = setup();
  // The host fills this in after open, as main.ts does: the tool needs the conversation it runs in.
  const calls: { reset?: () => Promise<void> } = {};
  const registry = createRegistry();
  registry.install(
    defineExtension({
      name: "test-reset",
      tools: [
        defineTool({
          name: "reset_now",
          description: "Ask the host for a fresh conversation.",
          parameters: obj({}),
          // Runs inside the turn: the reset must be placed, never awaited into a deadlock.
          execute: async () => {
            await calls.reset?.();
            return { output: [{ type: "text" as const, text: "resetting" }] };
          },
        }),
      ],
    }),
  );
  const conversation = await openConversation({
    storage: new MemoryStorage(),
    models,
    registry,
    agent,
  });
  calls.reset = () => conversation.reset();

  let seen = "";
  faux.setResponses([
    // A tool round: `stopReason: "toolUse"` is what makes Pi Durable execute the call.
    fauxAssistantMessage([fauxToolCall("reset_now", {})], { stopReason: "toolUse" }),
    (transcript) => {
      seen = JSON.stringify(transcript.messages);
      return fauxAssistantMessage("a fresh start");
    },
  ]);

  // The turn that asks for the reset ends at its boundary, before an answer: nothing is spoken.
  expect(await collect(conversation.submit("start over"))).toBe("");
  expect(await collect(conversation.submit("who are you"))).toBe("a fresh start");
  expect(seen).not.toContain("start over");
  expect(seen).toContain("who are you");
  await conversation.close();
});

test("a rotation needs two finished turns after the previous one", async () => {
  const { faux, models, agent } = setup();
  const conversation = await openConversation({
    storage: new MemoryStorage(),
    models,
    registry: createRegistry(),
    agent,
    ...rotationOf(smallLimit),
  });
  faux.setResponses([
    fauxAssistantMessage("first answer"),
    fauxAssistantMessage("The owner is fixing the build."),
    fauxAssistantMessage("second answer"),
    fauxAssistantMessage("third answer"),
  ]);
  await collect(conversation.submit(longTurn));
  await collect(conversation.submit(longTurn));
  await collect(conversation.submit(longTurn));
  // turn, handoff, turn, turn: the second long turn did not start another handoff.
  expect(faux.state.callCount).toBe(4);
  await conversation.close();
});

// s-tg-12: the controller model is switched with Pi's own `AgentChange`, and a restart returns to
// config because the stored model wins over `agent` on every reopen.
const twoModels = () => {
  const faux = fauxProvider({ models: [{ id: "model-a" }, { id: "model-b" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const agent = { model: { provider: faux.getModel().provider, modelId: "model-a" } };
  return { faux, models, agent };
};

test("setModel makes the root name the new model and the next request use it", async () => {
  const { faux, models, agent } = twoModels();
  const conversation = await openConversation({ storage: new MemoryStorage(), models, registry: createRegistry(), agent });
  expect(await conversation.model()).toBe("model-a");

  await conversation.setModel({ provider: agent.model.provider, modelId: "model-b", thinking: "minimal" });
  expect(await conversation.model()).toBe("model-b");

  const used: string[] = [];
  faux.setResponses([
    (_context, _options, _state, model) => {
      used.push(model.id);
      return fauxAssistantMessage("on b");
    },
  ]);
  expect(await collect(conversation.submit("hello"))).toBe("on b");
  expect(used).toEqual(["model-b"]);
  await conversation.close();
});

test("a stored model that differs from config is replaced by the startup setModel", async () => {
  const directory = mkdtempSync(join(tmpdir(), "homeagent-conversation-"));
  try {
    const path = join(directory, "homeagent.sqlite");
    const first = twoModels();
    const firstDb = await openDb(path);
    const firstConversation = await openConversation({ storage: await SqliteStorage.open(firstDb.database), models: first.models, registry: createRegistry(), agent: first.agent });
    await firstConversation.setModel({ provider: first.agent.model.provider, modelId: "model-b", thinking: "minimal" });
    await firstConversation.close();

    // Reopened with config naming model-a: the stored model-b still wins until run.ts sets it again.
    const second = twoModels();
    const secondDb = await openDb(path);
    const secondConversation = await openConversation({ storage: await SqliteStorage.open(secondDb.database), models: second.models, registry: createRegistry(), agent: second.agent });
    expect(await secondConversation.model()).toBe("model-b");
    await secondConversation.setModel({ provider: second.agent.model.provider, modelId: "model-a", thinking: "minimal" });
    expect(await secondConversation.model()).toBe("model-a");
    await secondConversation.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

// k-turn-1: one host entry point for a host-made turn (`event`); the task report `announce` is one
// caller of it, so a host turn carries facts and nothing else.

// Purpose: a host event is submitted as one turn with the input unchanged, and announce goes through it.
test("a host event is submitted as one turn with the input unchanged, and announce goes through it", async () => {
  const { faux, models, agent } = setup();
  const conversation = await openConversation({
    storage: new MemoryStorage(),
    models,
    registry: createRegistry(),
    agent,
  });
  // The user content each model request carried: what the root received for that turn.
  const received: (string | undefined)[] = [];
  const record: FauxResponseFactory = (transcript) => {
    const user = transcript.messages.filter((message) => message.role === "user").at(-1);
    received.push(typeof user?.content === "string" ? user.content : undefined);
    return fauxAssistantMessage("heard");
  };
  faux.setResponses([record, record]);
  const batch: Notification[] = [
    { id: "n-1", taskId: "t-1", revision: 2, kind: "completed", text: "one test fixed." },
  ];

  expect(await collect(conversation.announce(batch))).toBe("heard");
  expect(await collect(conversation.event("x"))).toBe("heard");
  // One turn each, and the content is the input itself, not a rewritten one.
  expect(received).toEqual([reportInput(batch), "x"]);
  await conversation.close();
});
