// Deltas of one turn: what the owner hears from `submit` and `announce`, and what a failed or
// aborted run does instead (conversation-stream.ts, through `conversation.ts`).
import { expect, test } from "bun:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, MemoryStorage } from "@earendil-works/pi-durable";
import type { Notification } from "../types";
import { finalRemainder, openConversation } from "./conversation";
import { stream, type Root } from "./conversation-stream";
import { api, collect, context, outputText, setup } from "./conversation-fixture";
import { MockTaskController } from "./mock-tasks";
import { createTaskTools } from "./tools";

test("submit streams the whole reply once, including the final-entry remainder", async () => {
  const { faux, models, agent } = setup();
  const conversation = await openConversation({
    storage: new MemoryStorage(),
    models,
    registry: createRegistry(),
    agent,
  });
  faux.setResponses([fauxAssistantMessage("The build is fixed and the checks pass.")]);

  expect(await collect(conversation.submit("fix the build"))).toBe(
    "The build is fixed and the checks pass.",
  );
  await conversation.close();
});

test("the heard note prefixes the next user turn", async () => {
  const { faux, models, agent } = setup();
  const conversation = await openConversation({
    storage: new MemoryStorage(),
    models,
    registry: createRegistry(),
    agent,
  });
  const heard = 'the previous reply was cut off after "the build is"; the rest was not heard';
  faux.setResponses([
    (context) =>
      fauxAssistantMessage(
        JSON.stringify(context.messages).includes("cut off after") ? "noted" : "missing note",
      ),
  ]);

  expect(await collect(conversation.submit("carry on", { heard }))).toBe("noted");
  await conversation.close();
});

test("the final-entry remainder is what no partial carried", () => {
  expect(finalRemainder("the whole answer", "the whole ")).toBe("answer");
  expect(finalRemainder("a new answer", "an old prefix")).toBe("a new answer");
});

test("abort stops the reply and the next turn still answers", async () => {
  const { faux, models, agent } = setup(20);
  const conversation = await openConversation({
    storage: new MemoryStorage(),
    models,
    registry: createRegistry(),
    agent,
  });
  faux.setResponses([
    fauxAssistantMessage("one two three four five six seven eight nine ten eleven twelve"),
    fauxAssistantMessage("ready"),
  ]);

  const stream = conversation.submit("talk for a while")[Symbol.asyncIterator]();
  expect((await stream.next()).done).toBe(false);
  await conversation.abort();
  while (!(await stream.next()).done) {
    // drain whatever was already streamed before the abort reached the provider
  }

  expect(await collect(conversation.submit("again"))).toBe("ready");
  await conversation.close();
});

test("a queued second turn does not replay the reply that is still busy", async () => {
  const { faux, models, agent } = setup(50);
  const conversation = await openConversation({
    storage: new MemoryStorage(),
    models,
    registry: createRegistry(),
    agent,
  });
  faux.setResponses([
    fauxAssistantMessage("the first answer keeps talking for a while so the next turn queues"),
    fauxAssistantMessage("second answer"),
  ]);

  const first = conversation.submit("first turn")[Symbol.asyncIterator]();
  expect((await first.next()).done).toBe(false);
  const second = collect(conversation.submit("second turn"));

  expect(await second).toBe("second answer");
  while (!(await first.next()).done) {
    // let the first run finish before the test closes the storage
  }
  await conversation.close();
});

test("a model failure is thrown with the provider text, unlike a barge-in", async () => {
  const { faux, models, agent } = setup();
  const conversation = await openConversation({
    storage: new MemoryStorage(),
    models,
    registry: createRegistry(),
    agent,
  });
  faux.setResponses([
    fauxAssistantMessage("", { stopReason: "error", errorMessage: "provider refused the request" }),
  ]);

  await expect(collect(conversation.submit("fix the build"))).rejects.toThrow(
    "provider refused the request",
  );
  await conversation.close();
});

test("an unavailable model throws the live failure text, not the bare reason", async () => {
  const { models } = setup();
  const conversation = await openConversation({
    storage: new MemoryStorage(),
    models,
    registry: createRegistry(),
    agent: { model: { provider: "missing", modelId: "not-there" } },
  });

  await expect(collect(conversation.submit("fix the build"))).rejects.toThrow(
    "Model missing/not-there is not available",
  );
  await conversation.close();
});

test("announce speaks the merged notification batch", async () => {
  const { faux, models, agent } = setup();
  const conversation = await openConversation({
    storage: new MemoryStorage(),
    models,
    registry: createRegistry(),
    agent,
  });
  const notification: Notification = {
    id: "n-1",
    taskId: "t-1",
    revision: 2,
    kind: "completed",
    text: "task t-1 finished: all checks passed",
  };
  faux.setResponses([
    (context) =>
      fauxAssistantMessage(
        JSON.stringify(context.messages).includes("task t-1 finished: all checks passed")
          ? "The build is done and the checks pass."
          : "I lost the report.",
      ),
  ]);

  expect(await collect(conversation.announce([notification]))).toBe(
    "The build is done and the checks pass.",
  );
  await conversation.close();
});

test("an approval is announced with its request id and no tool answers it", async () => {
  const { faux, models, agent } = setup();
  const conversation = await openConversation({
    storage: new MemoryStorage(),
    models,
    registry: createRegistry(),
    agent,
  });
  const controller = new MockTaskController();
  const started = await controller.start({
    requestKey: "session-1:call-1",
    objective: "fix it",
    constraints: [],
    acceptance: [],
  });
  if ("refused" in started) throw new Error(started.refused);
  const { requestId, notification } = controller.requestApproval(started.taskId, "Write src/main.ts?");

  let prompt = "";
  faux.setResponses([
    (transcript) => {
      prompt = JSON.stringify(transcript.messages);
      return fauxAssistantMessage(
        prompt.includes(`request_id=${requestId}`)
          ? "May I write src/main.ts?"
          : "I lost the request id.",
      );
    },
  ]);
  expect(await collect(conversation.announce([notification]))).toBe("May I write src/main.ts?");
  expect(prompt).toContain(`request_id=${requestId}`);

  // s-oral-3: the model cannot answer a request — the host hears the owner's own words and applies
  // them, so no tool of that name exists; the status view still names what waits.
  expect(createTaskTools(controller, "session-1").map((tool) => tool.name)).not.toContain(
    "answer_request",
  );
  const [, getTaskStatus] = createTaskTools(controller, "session-1");
  expect(
    outputText(await getTaskStatus.execute({ task_id: started.taskId }, api("call-2"), context)),
  ).toContain(`request_id=${requestId}`);
  await conversation.close();
});


/** One live document as the library writes it (`live.d.ts`): the run, its partial text, its tool round. */
const liveDoc = (parts: { text?: string; tools?: boolean }) => ({
  "pi.live": {
    run: { inputs: ["s-1"] },
    ...(parts.tools === true
      ? { tools: [{ callId: "c-1", name: "probe", status: "running" }] }
      : {}),
    ...(parts.text === undefined
      ? {}
      : { generation: { attempt: 1, message: { content: [{ type: "text", text: parts.text }] } } }),
  },
});

/**
 * A stream root whose live document the test scripts: `watch` hands the values over one at a time,
 * as the real one does, and `entries` returns the optional committed entries. The cast is the fake:
 * `stream` reads `watch`, `entries` and the admission's `wait` only.
 */
const scriptedRoot = (
  values: Record<string, unknown>[],
  entries: Record<string, unknown>[] = [],
) => {
  type Call = { kind: "value"; value: { docs: Record<string, unknown> }; ops: []; retired: false };
  let listener: ((call: Call) => Promise<void>) | undefined;
  let signalDelivered: () => void = () => undefined;
  const delivered = new Promise<void>((resolve) => { signalDelivered = resolve; });
  const watch = {
    value: { docs: {} },
    start(next: (call: Call) => Promise<void>) {
      listener = next;
      void (async () => {
        for (const docs of values) {
          // A task between values, so the consumer takes every delta before the next frame.
          await new Promise((resolve) => setTimeout(resolve, 0));
          await listener?.({ kind: "value", value: { docs }, ops: [], retired: false });
        }
        signalDelivered();
      })();
    },
    stop: async () => ({ kind: "stopped" as const }),
  };
  const root = { watch: async () => watch, entries: async () => ({ items: entries }) } as unknown as Root;
  const admit = (async () => ({
    id: "s-1",
    wait: async () => {
      await delivered;
      return { status: "done", answer: "e-1" };
    },
  })) as unknown as Parameters<typeof stream>[1];
  return { root, admit };
};

const toolCallEntry = (text: string) => ({
  id: "tool-entry",
  model: [{
    role: "assistant",
    content: [
      { type: "text", text },
      { type: "toolCall", id: "c-1", name: "probe", arguments: {} },
    ],
  }],
});

// Purpose: a tool round ends the segment after the words before it and before the words after it.
test("a tool round ends the segment between the text before the tool and the text after it", async () => {
  const { root, admit } = scriptedRoot([
    liveDoc({ text: "I will check." }),
    liveDoc({ tools: true }),
    liveDoc({ text: "Done." }),
  ]);
  const heard: string[] = [];
  const segments: string[] = [];
  for await (const delta of stream(root, admit, undefined, () => segments.push(heard.join("")))) {
    heard.push(delta);
  }

  // One end, after the first text was yielded and before the second.
  expect(segments).toEqual(["I will check."]);
  expect(heard.join("")).toBe("I will check.Done.");
});

// Purpose: a tool round with no words before it does not end a segment.
test("a tool round with no text before it calls onSegmentEnd zero times", async () => {
  const { root, admit } = scriptedRoot([
    liveDoc({ tools: true }),
    liveDoc({ text: "Done." }),
  ]);
  const heard: string[] = [];
  const segments: string[] = [];
  for await (const delta of stream(root, admit, undefined, () => segments.push(heard.join("")))) {
    heard.push(delta);
  }

  expect(segments).toEqual([]);
  expect(heard.join("")).toBe("Done.");
});

// Purpose: the committed tool-calling message supplies the tail its throttled partial never carried.
test("the words before a tool call are completed from the committed entry", async () => {
  const { root, admit } = scriptedRoot([
    liveDoc({ text: "I will check the Telegram si" }),
    liveDoc({ tools: true }),
    liveDoc({ text: "Done." }),
  ], [toolCallEntry("I will check the Telegram side.")]);
  const heard: string[] = [];
  const segments: string[] = [];
  for await (const delta of stream(root, admit, undefined, () => segments.push(heard.join("")))) {
    heard.push(delta);
  }

  expect(segments).toEqual(["I will check the Telegram side."]);
  expect(heard.join("")).toBe("I will check the Telegram side.Done.");
});

// Purpose: a tool-calling message with no live partial still delivers all of its committed words.
test("the words before a tool call are delivered when no partial arrived", async () => {
  const { root, admit } = scriptedRoot([
    liveDoc({ tools: true }),
    liveDoc({ text: "Done." }),
  ], [toolCallEntry("我查一下。")]);
  const heard: string[] = [];
  const segments: string[] = [];
  for await (const delta of stream(root, admit, undefined, () => segments.push(heard.join("")))) {
    heard.push(delta);
  }

  expect(segments).toEqual(["我查一下。"]);
  expect(heard.join("")).toBe("我查一下。Done.");
});

// Purpose: a tool-round value never emits the previous message's stale partial.
test("a tool round ignores the old partial it still carries", async () => {
  const { root, admit } = scriptedRoot([
    liveDoc({ text: "old partial", tools: true }),
    liveDoc({ text: "Done." }),
  ]);
  const heard: string[] = [];
  for await (const delta of stream(root, admit)) heard.push(delta);

  expect(heard.join("")).toBe("Done.");
});

// Purpose: a turn's ended says done for an answered run and aborted for a stopped one.
test("a turn's ended says done for an answered run and aborted for a stopped one", async () => {
  const { faux, models, agent } = setup(20);
  const conversation = await openConversation({
    storage: new MemoryStorage(),
    models,
    registry: createRegistry(),
    agent,
  });
  faux.setResponses([
    fauxAssistantMessage("one two three four five six seven eight nine ten eleven twelve"),
    fauxAssistantMessage("ready"),
  ]);

  const stopped = conversation.submit("talk for a while");
  const reader = stopped[Symbol.asyncIterator]();
  expect((await reader.next()).done).toBe(false);
  await conversation.abort();
  while (!(await reader.next()).done) {
    // drain whatever was already streamed before the abort reached the provider
  }
  expect(await stopped.ended).toEqual({ status: "unanswered", reason: "aborted" });

  const answered = conversation.submit("again");
  expect(await collect(answered)).toBe("ready");
  expect(await answered.ended).toEqual({ status: "done" });
  await conversation.close();
});
