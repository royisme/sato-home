// `compact()` and `reset(note)` (s-tg-11): the owner's /compact forces the rotation now, and /new
// resets with the host's lines alone.
import { expect, test } from "bun:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, MemoryStorage } from "@earendil-works/pi-durable";
import { HANDOFF_INPUT, openConversation } from "./conversation";
import { collect, rotationOf, setup } from "./conversation-fixture";

const until = async (done: () => boolean) => {
  for (let i = 0; i < 400 && !done(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(done()).toBe(true);
};

const open = async (tokensPerSecond?: number, note?: () => Promise<string>) => {
  const { faux, models, agent } = setup(tokensPerSecond);
  const conversation = await openConversation({
    storage: new MemoryStorage(),
    models,
    registry: createRegistry(),
    agent,
    ...rotationOf(40000, note),
  });
  return { faux, conversation };
};

test("compact below the soft limit: one handoff request, a context that starts with it", async () => {
  const { faux, conversation } = await open(undefined, async () => "- task t-1: running");
  let handoffRequests = 0;
  let seen = "";
  faux.setResponses([
    fauxAssistantMessage("first answer, a fairly long line so the old context is bigger than the handoff"),
    (transcript) => {
      if (JSON.stringify(transcript.messages).includes(HANDOFF_INPUT)) handoffRequests += 1;
      return fauxAssistantMessage("Fixing the build.");
    },
    (transcript) => {
      seen = JSON.stringify(transcript.messages);
      return fauxAssistantMessage("second answer");
    },
  ]);
  await collect(conversation.submit("a first turn with some words in it, to give the context a size"));
  await until(() => !conversation.rotating());

  const result = await conversation.compact();
  expect(result.outcome).toBe("rotated");
  expect(handoffRequests).toBe(1);
  expect(result.afterTokens).toBeLessThan(result.beforeTokens);

  await collect(conversation.submit("second turn"));
  expect(seen).toContain("Fixing the build.");
  expect(seen).toContain("- task t-1: running");
  expect(seen).not.toContain("first answer");
  await conversation.close();
});

test("compact while a turn streams is busy and sends no handoff request", async () => {
  const { faux, conversation } = await open(20);
  faux.setResponses([fauxAssistantMessage("a slow answer that keeps streaming for a while"), fauxAssistantMessage("unused")]);
  const turn = collect(conversation.submit("hello"));
  await until(() => faux.state.callCount === 1);

  expect((await conversation.compact()).outcome).toBe("busy");
  await turn;
  expect(faux.state.callCount).toBe(1);
  await conversation.close();
});

test("two compacts with no turn between: rotated, then fresh", async () => {
  const { faux, conversation } = await open();
  faux.setResponses([fauxAssistantMessage("first answer"), fauxAssistantMessage("The owner is fixing the build.")]);
  await collect(conversation.submit("hello"));
  await until(() => !conversation.rotating());

  expect((await conversation.compact()).outcome).toBe("rotated");
  expect((await conversation.compact()).outcome).toBe("fresh");
  expect(faux.state.callCount).toBe(2);
  await conversation.close();
});

test("a turn submitted during compact is admitted after the reset", async () => {
  const { faux, conversation } = await open(5);
  let seen = "";
  faux.setResponses([
    fauxAssistantMessage("first answer"),
    fauxAssistantMessage("The owner is fixing the build and the check is still running."),
    (transcript) => {
      seen = JSON.stringify(transcript.messages);
      return fauxAssistantMessage("second answer");
    },
  ]);
  await collect(conversation.submit("hello"));
  await until(() => !conversation.rotating());

  const compacting = conversation.compact();
  await until(() => conversation.rotating());
  expect(await collect(conversation.submit("second turn"))).toBe("second answer");
  expect((await compacting).outcome).toBe("rotated");
  expect(seen).toContain("The owner is fixing the build");
  expect(seen).not.toContain("first answer");
  await conversation.close();
});

test("abort during the compaction's handoff gives aborted and the old context stays", async () => {
  const { faux, conversation } = await open(5);
  let last = "";
  const reply = (transcript: { messages: readonly unknown[] }) => {
    last = JSON.stringify(transcript.messages);
    return fauxAssistantMessage("The owner is fixing the build and the check is still running.");
  };
  faux.setResponses([fauxAssistantMessage("first answer"), reply, reply, reply]);
  await collect(conversation.submit("hello"));
  await until(() => !conversation.rotating());

  const compacting = conversation.compact();
  await until(() => faux.state.callCount === 2);
  await conversation.abort();
  expect((await compacting).outcome).toBe("aborted");
  await collect(conversation.submit("second turn"));
  expect(last).toContain("first answer");
  await conversation.close();
}, 20000);

test("compact without a rotation is off", async () => {
  const { faux, models, agent } = setup();
  const conversation = await openConversation({ storage: new MemoryStorage(), models, registry: createRegistry(), agent });
  expect(faux.state.callCount).toBe(0);
  expect((await conversation.compact()).outcome).toBe("off");
  await conversation.close();
});

test("reset(note): the next request starts with the note; reset() carries nothing", async () => {
  const { faux, conversation } = await open();
  const seen: string[] = [];
  const reply = (transcript: { messages: readonly unknown[] }) => {
    seen.push(JSON.stringify(transcript.messages));
    return fauxAssistantMessage("ok");
  };
  faux.setResponses([fauxAssistantMessage("first answer"), reply, reply]);
  await collect(conversation.submit("hello"));
  await conversation.reset("[host state]\n- task t1: running");
  await collect(conversation.submit("next"));
  expect(seen[0]).toContain("[host state]");
  expect(seen[0]).toContain("- task t1: running");
  expect(seen[0]).not.toContain("first answer");

  await conversation.reset();
  await collect(conversation.submit("again"));
  expect(seen[1]).not.toContain("task t1");
  await conversation.close();
});
