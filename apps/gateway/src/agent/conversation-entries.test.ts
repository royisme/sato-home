// The dream pass's export: `readEntries` keeps the owner's turns and drops everything else
// (conversation-entries.ts, through `conversation.ts`).
import { expect, test } from "bun:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineExtension, defineTool, MemoryStorage } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { openConversation } from "./conversation";
import { collect, longTurn, rotationOf, setup, smallLimit } from "./conversation-fixture";

// p-f2: the dream pass reads the owner's turns from the committed entries, not the live context.

test("readEntries keeps the owner's text across a rotation and pages by cursor", async () => {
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
  ]);

  expect(await collect(conversation.submit(longTurn))).toBe("first answer");
  expect(await collect(conversation.submit("second turn"))).toBe("second answer");

  const all = await conversation.readEntries(undefined);
  // The turn before the reset is still readable: the raw entries outlive the live context, and the
  // reset itself carries no model message, so it is not an entry here.
  expect(all.entries.map((entry) => entry.role)).toEqual([
    "user",
    "assistant",
    "user",
    "assistant",
    "user",
    "assistant",
  ]);
  expect(all.entries[0]?.text).toBe(longTurn);
  expect(all.entries[1]?.text).toBe("first answer");
  // The rotation's handoff input is a user entry; its `[handoff]` prefix is what dream.ts drops.
  expect(all.entries[2]?.text.startsWith("[handoff]")).toBe(true);
  expect(all.entries[4]?.text).toBe("second turn");
  expect(all.entries[5]?.text).toBe("second answer");
  // The cursor is the last exported id, and reading on from it finds nothing new.
  const more = await conversation.readEntries(all.cursor);
  expect(more.entries).toEqual([]);
  expect(more.cursor).toBe(all.cursor);
  await conversation.close();
});

test("readEntries drops a tool round and the thinking that came with it", async () => {
  const { faux, models, agent } = setup();
  const registry = createRegistry();
  registry.install(
    defineExtension({
      name: "test-echo",
      tools: [
        defineTool({
          name: "echo",
          description: "Echo the message.",
          parameters: obj({}),
          execute: async () => ({ output: [{ type: "text" as const, text: "echoed" }] }),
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
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("echo", {})], { stopReason: "toolUse" }),
    fauxAssistantMessage("all done"),
  ]);

  expect(await collect(conversation.submit("please echo"))).toBe("all done");
  const { entries } = await conversation.readEntries(undefined);
  // The assistant's tool-call entry has no text and the tool result is not a turn of the owner's:
  // only the input and the final answer are memory.
  expect(entries.map((entry) => `${entry.role}: ${entry.text}`)).toEqual([
    "user: please echo",
    "assistant: all done",
  ]);
  await conversation.close();
});
