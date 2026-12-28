// Proves think spans are stripped from model replies and replayed history while other blocks stay untouched.
import { expect, test } from "bun:test";
import { createRegistry, MemoryStorage } from "@earendil-works/pi-durable";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { openConversation } from "./conversation";
import { collect, setup } from "./conversation-fixture";
import { stripThink, stripThinkExtension } from "./strip-think";

test("stripThink removes every think span and trims", () => {
  expect(stripThink("<think>a\nb</think>\nHello <think>c</think>there ")).toBe("Hello there");
  expect(stripThink("plain")).toBe("plain");
});

test("the afterResponse hook rewrites text blocks in place and leaves others alone", async () => {
  const registration = stripThinkExtension.hooks?.[0] as unknown as {
    handlers: { afterResponse: (message: unknown) => void };
  };
  const message = {
    content: [
      { type: "text", text: "<think>secret</think>Hi" },
      { type: "toolCall", id: "1", name: "x", arguments: {} },
    ],
  };
  registration.handlers.afterResponse(message);
  expect(message.content[0]).toEqual({ type: "text", text: "Hi" });
  expect(message.content[1]?.type).toBe("toolCall");
});

test("the afterResponse hook removes a text block that is empty after stripping", () => {
  const registration = stripThinkExtension.hooks?.[0] as unknown as {
    handlers: { afterResponse: (message: unknown) => void };
  };
  const message = {
    content: [
      { type: "text", text: "<think>secret\nreason</think>" },
      { type: "toolCall", id: "1", name: "x", arguments: {} },
      { type: "text", text: "plain" },
    ],
  };
  registration.handlers.afterResponse(message);
  expect(message.content).toEqual([
    { type: "toolCall", id: "1", name: "x", arguments: {} },
    { type: "text", text: "plain" },
  ]);
});

test("the afterResponse hook leaves a block without a think span unchanged", () => {
  const registration = stripThinkExtension.hooks?.[0] as unknown as {
    handlers: { afterResponse: (message: unknown) => void };
  };
  const message = { content: [{ type: "text", text: "  plain\n" }] };
  registration.handlers.afterResponse(message);
  expect(message.content[0]?.text).toBe("  plain\n");
});

test("openConversation strips think spans from the reply and the replayed history", async () => {
  const fixture = setup();
  const conversation = await openConversation({
    storage: new MemoryStorage(),
    models: fixture.models,
    registry: createRegistry(),
    agent: fixture.agent,
  });
  fixture.faux.setResponses([
    fauxAssistantMessage("<think>hidden plan</think>Visible answer"),
    (context) => fauxAssistantMessage(JSON.stringify(context.messages).includes("hidden plan") ? "leak" : "clean"),
  ]);
  expect(await collect(conversation.submit("one"))).toBe("Visible answer");
  expect(await collect(conversation.submit("two"))).toBe("clean");
  await conversation.close();
});
