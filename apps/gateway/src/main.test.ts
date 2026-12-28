// The voice loop over a fake conversation: the page is served, an announcement waits for a listener,
// and the speech service refuses to start without both voice keys. Caller: `bun test`.

import { expect, test } from "bun:test";
import type { Conversation } from "./agent/conversation";
import { turnStream } from "./agent/conversation-fixture";
import { MockTaskController } from "./agent/mock-tasks";
import { openDb } from "./db/open";
import { startVoiceLoop, type VoiceLoop } from "./voice-loop";
import { createOwnerTurns } from "./owner-turn";
import { createSpeech } from "./voice/speech";
import { tokenInPage } from "./channels/page/gateway";
import type { Notification } from "./types";

const KEYS = { GEMINI_API_KEY: "gemini-test-key", FISH_AUDIO_API_KEY: "fish-test-key" };

/**
 * The real conversation is faked at its interface: nothing in these tests may reach a provider.
 * `reply` is what a turn "says"; the default empty reply keeps TTS out of the loop entirely.
 */
const fakeConversation = (reply = "") => {
  const announcements: Notification[][] = [];
  const submits: string[] = [];
  const conversation: Conversation = {
    submit: (text) => {
      submits.push(text);
      return turnStream((async function* () {
        yield reply;
      })());
    },
    lastOwnerChannel: () => undefined,
    event: () => {
      throw new Error("the fake conversation has no host event");
    },
    announce: (batch) =>
      turnStream((async function* () {
        // The real conversation submits only when the stream is read; nothing read, nothing spent.
        announcements.push(batch);
        yield reply;
      })()),
    abort: () => Promise.resolve(),
    interrupt: () => Promise.resolve("stopped"),
    // The persona path of p-a: this fake keeps no agent, so the calls only have to be there.
    configure: () => Promise.resolve(),
    reset: () => Promise.resolve(),
    rotating: () => false,
    compact: async () => ({ outcome: "off" as const, beforeTokens: 0, afterTokens: 0 }),
    busy: () => false,
    setModel: async () => {},
    model: async () => undefined,
    instructions: () => Promise.resolve(undefined),
    deferredNames: async () => [],
    // The dream pass reads no entries here: this fake keeps no transcript.
    readEntries: async () => ({ entries: [], cursor: "" }),
    // This fake starts no task: the contact task needs a real harness (r-b).
    startTask: async () => {
      throw new Error("the fake conversation starts no task");
    },
    resume: () => {},
    close: () => Promise.resolve(),
  };
  return { conversation, announcements, submits };
};

const start = async (options: { reply?: string; onStage?: (stage: string) => void } = {}) => {
  const db = await openDb(":memory:");
  const fake = fakeConversation(options.reply);
  const stage = options.onStage ?? (() => {});
  const loop = startVoiceLoop({
    env: KEYS,
    database: db.database,
    conversation: fake.conversation,
    // The owner turn and the speech service `run.ts` builds (d-peers-1), over the real factories.
    ownerTurns: createOwnerTurns({ conversation: fake.conversation, timeZone: "UTC", onStage: stage }),
    speech: createSpeech(KEYS, stage),
    controller: new MockTaskController(),
    port: 0,
    mockDelayMs: 0,
    ...(options.onStage === undefined ? {} : { onStage: options.onStage }),
  });
  return { loop, db, ...fake };
};

/** The token the served page carries; the upgrade is refused without it. */
const tokenOf = async (base: string) => {
  const html = await (await fetch(`${base}/`)).text();
  const token = tokenInPage(html);
  expect(token).toBeDefined();
  return token!;
};

/** Bun's client can set the Origin header the way a page does; the DOM typings shadow its type. */
const Client = WebSocket as unknown as new (
  url: string,
  options: { headers: Record<string, string> },
) => WebSocket;

type Message = Record<string, unknown>;

/** One page on the server: what it sent, in order. */
const openPage = async (loop: VoiceLoop) => {
  const base = `http://127.0.0.1:${loop.port}`;
  const ws = new Client(`ws://127.0.0.1:${loop.port}/ws?token=${await tokenOf(base)}`, {
    headers: { origin: base },
  });
  const received: Message[] = [];
  ws.addEventListener("message", (event) => {
    if (typeof event.data === "string") received.push(JSON.parse(event.data) as Message);
  });
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve);
    ws.addEventListener("error", () => reject(new Error("the upgrade was refused")));
  });
  const states = () => received.filter((message) => message.type === "state");
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 400 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  };
  return { ws, received, states, until, base };
};

test("the server serves the page and holds the announcement while no page listens", async () => {
  const stages: string[] = [];
  const { loop, db, announcements } = await start({ onStage: (stage) => stages.push(stage) });
  try {
    const response = await fetch(`http://127.0.0.1:${loop.port}/`);
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).not.toContain(KEYS.GEMINI_API_KEY);
    expect(body).not.toContain(KEYS.FISH_AUDIO_API_KEY);

    expect(loop.state().voice).toBe("IDLE");
    expect(loop.state().tasks).toEqual([]);

    // Nobody is connected, so the announcement waits out the quiet tail and goes back to pending.
    expect(await loop.mockEvent()).toBe("returned_pending");
    expect(stages).toContain("mock_event");
    expect(stages).toContain("announcement_interrupted");
    // Nothing was spoken into the conversation: an announcement no page can hear costs nothing.
    expect(announcements).toHaveLength(0);

    const state = loop.state();
    expect(state.tasks.map((task) => task.state)).toEqual(["completed"]);
    expect(state.notifications).toHaveLength(1);
    expect(state.notifications[0]!.kind).toBe("completed");
  } finally {
    await loop.stop();
    await db.close();
  }
});

test("a connected page hears the announcement and its ack closes the window", async () => {
  const { loop, db } = await start();
  const page = await openPage(loop);
  try {
    await page.until(() => page.states().length > 0);
    expect(page.states()[0]!.voice).toBe("IDLE");

    const event = loop.mockEvent();
    // The status view reaches the page without any message from it.
    await page.until(
      () => ((page.states().at(-1)?.notifications as Notification[] | undefined) ?? []).length === 1,
    );
    const announced = page.states().at(-1)!.notifications as Notification[];
    expect(announced[0]!.kind).toBe("completed");

    // The empty fake reply sends no sentence, so no TTS call is made; the ack window still opens.
    await page.until(() => loop.state().voice === "ACK_WINDOW");
    expect(loop.state().voice).toBe("ACK_WINDOW");
    page.ws.send(JSON.stringify({ type: "ack", notificationId: announced[0]!.id }));
    expect(await event).toBe("acknowledged");
    // The same ack is a control message, so the page sees the notification gone.
    await page.until(
      () => ((page.states().at(-1)?.notifications as Notification[] | undefined) ?? []).length === 0,
    );
  } finally {
    page.ws.close();
    await loop.stop();
    await db.close();
  }
});

test("starting without both voice keys fails on the key names, never on their values", () => {
  expect(() => createSpeech({ GEMINI_API_KEY: KEYS.GEMINI_API_KEY }, () => {})).toThrow("GEMINI_API_KEY and FISH_AUDIO_API_KEY must be set");
});
