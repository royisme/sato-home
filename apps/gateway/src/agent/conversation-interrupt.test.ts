// The barge-in seam (k-bargein-1): `interrupt` leaves a tool call in flight running and a steered
// input joins its run after the result; with no tool call it is `abort()`; a steer to an idle
// conversation runs as a turn of its own. Real `openConversation`, faux provider, no model.
import { expect, test } from "bun:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineExtension, defineTool, MemoryStorage } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { openConversation } from "./conversation";
import { collect, setup } from "./conversation-fixture";

/** A `slow_search` tool that runs until the test releases it, and says when it started. */
const blockingTool = () => {
  let started!: () => void;
  const running = new Promise<void>((resolve) => (started = resolve));
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const registry = createRegistry();
  registry.install(
    defineExtension({
      name: "test-search",
      tools: [
        defineTool({
          name: "slow_search",
          description: "Search for a while.",
          parameters: obj({}),
          execute: async () => {
            started();
            await released;
            return { output: [{ type: "text" as const, text: "sunny all week" }] };
          },
        }),
      ],
    }),
  );
  return { registry, running, release };
};

test("a tool call in flight goes on: interrupt answers working and the steered words join the run after its result", async () => {
  const { faux, models, agent } = setup();
  const tool = blockingTool();
  const conversation = await openConversation({ storage: new MemoryStorage(), models, registry: tool.registry, agent });
  let transcript = "";
  faux.setResponses([
    fauxAssistantMessage([fauxText("Let me search."), fauxToolCall("slow_search", {})], { stopReason: "toolUse" }),
    (context) => {
      transcript = JSON.stringify(context.messages);
      return fauxAssistantMessage("Sunny all week, and costco has eggs.");
    },
  ]);

  const a = conversation.submit("what is the weather");
  const aText = collect(a);
  await tool.running;
  expect(await conversation.interrupt()).toBe("working");

  const bText = collect(conversation.submit("and costco too", { whenBusy: "steer" }));
  // Steer admission is a few storage commits; the tool is released only once B is queued.
  await Bun.sleep(50);
  tool.release();

  expect(await bText).toBe("Sunny all week, and costco has eggs.");
  expect(await a.ended).toEqual({ status: "done" });
  expect(await aText).toContain("Let me search.");
  // B's user entry is placed after the tool's result and is the last message before the model's answer.
  const result = transcript.indexOf("sunny all week");
  const steered = transcript.indexOf("and costco too");
  expect(result).toBeGreaterThan(-1);
  expect(steered).toBeGreaterThan(result);
  expect(transcript.indexOf("Let me search.")).toBeLessThan(result);
  // One run answered both: the tool round, then one answer.
  expect(faux.state.callCount).toBe(2);
  await conversation.close();
});

test("with no tool call in flight interrupt stops the message being written, and the steered words run as their own turn", async () => {
  const { faux, models, agent } = setup(20);
  const conversation = await openConversation({ storage: new MemoryStorage(), models, registry: createRegistry(), agent });
  faux.setResponses([
    fauxAssistantMessage("one two three four five six seven eight nine ten eleven twelve"),
    fauxAssistantMessage("ready"),
  ]);

  const a = conversation.submit("talk for a while");
  const reader = a[Symbol.asyncIterator]();
  expect((await reader.next()).done).toBe(false);
  expect(await conversation.interrupt()).toBe("stopped");
  while (!(await reader.next()).done) {
    // drain whatever was already streamed before the abort reached the provider
  }
  expect(await a.ended).toEqual({ status: "unanswered", reason: "aborted" });

  expect(await collect(conversation.submit("again", { whenBusy: "steer" }))).toBe("ready");
  await conversation.close();
});

test("a steered input to an idle conversation runs as today", async () => {
  const { faux, models, agent } = setup();
  const conversation = await openConversation({ storage: new MemoryStorage(), models, registry: createRegistry(), agent });
  faux.setResponses([fauxAssistantMessage("hello there")]);

  expect(await collect(conversation.submit("hi", { whenBusy: "steer" }))).toBe("hello there");
  await conversation.close();
});
