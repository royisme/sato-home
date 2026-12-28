// Proves chat presence, wake delivery after a page or voice port disappears, and direct notes through the real page stream port.
import { afterEach, expect, test } from "bun:test";
import { createConversationsDoor, handleConversationsRequest } from "../channels/page/conversations";
import { openDb } from "../db/open";
import { createNotifier } from "../reach/notify";
import { createDelivery, type DeliveryDeps } from "./delivery";
import { createIntake } from "./intake";
import { createJournal, type Conv, type JournalRow } from "./journal";
import { createThreads } from "./threads";

const AT = Date.parse("2026-12-01T14:00:00Z");
const QUIET = { start: "22:00", end: "08:00", timeZone: "UTC" };
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

async function setup(beforeReply?: (conv: Conv) => Promise<void>, voicePorts: Pick<DeliveryDeps["ports"], "device"> = {}) {
  const db = await openDb(":memory:");
  cleanups.push(() => db.close());
  const { database } = db;
  const clock = { now: AT };
  const now = () => clock.now;
  const notifier = createNotifier({ database, now, quiet: QUIET });
  const journal = createJournal(database, now);
  const threads = createThreads(database, now);
  const thread = await database.transaction((tx) => threads.open("French", tx));
  thread.apply();
  const turns: Conv[] = [];
  const wakes: Promise<void>[] = [];
  const telegram: string[] = [];
  // One-mind voice keeps intake's wake promise open until the turn settles, as text does.
  const oneMind = () => true;
  const intake = createIntake({ journal, oneMind, async *talk(input) {
    turns.push(input.conv);
    await beforeReply?.(input.conv);
    const full = "The result is ready.";
    yield full;
    await journal.add({ kind: "agent_said", conv: input.conv, payload: { full, reply_to: input.seq } });
  } });
  const door = createConversationsDoor({ spaces: { personaDir: "/nonexistent", notifier: { enqueue: () => { throw new Error("no rename here"); } }, announce: () => {}, onStage: () => {} }, intake, threads, journal, database, now, ownerWords: (text) => text });
  const delivery = createDelivery({
    database, notifier, journal, now, oneMind, onStage: () => {}, quiet: () => QUIET,
    wake: (conv, ids) => {
      const wake = intake.wake(conv, ids);
      wakes.push(wake);
      return wake;
    },
    nightFacts: async (row) => ({ kind: row.kind }),
    ports: {
      get chat() { return door.chatPort(); },
      get device() { return voicePorts.device; },
      telegram: { async send(text) { telegram.push(text); return { ok: true }; } },
    },
  });
  intake.wakeThrough({ runWake: delivery.runWake, onOwnerIdle: delivery.take });
  cleanups.push(async () => { delivery.stop(); });
  delivery.start();
  await delivery.take();

  const stream = async (conv: "chat" | "space") => {
    const abort = new AbortController();
    cleanups.push(async () => abort.abort());
    const url = new URL("http://localhost/api/conversations/stream");
    url.searchParams.set("conv", conv === "chat" ? "chat" : thread.conv);
    const response = await handleConversationsRequest(new Request(url, { signal: abort.signal }), url, door, () => {});
    expect(response.status).toBe(200);
    return { response, close: () => abort.abort() };
  };
  const say = (minutesAgo: number, kind: "owner_said" | "agent_said", payload: JournalRow["payload"]) => {
    clock.now = AT - minutesAgo * 60_000;
    return journal.add({ kind, conv: "chat", payload });
  };
  const task = async (conv: Conv = "chat") => {
    clock.now = AT;
    await database.run(
      `INSERT INTO ha_tasks (id, project, request_key, objective, constraints, acceptance, state, created_at, conv, started_via)
       VALUES ('task-1', 'fixture', 'task-1', 'fixture work', '[]', '[]', 'completed', ?, ?, 'telegram')`, AT, conv,
    );
    return notifier.enqueue({ id: "result-1", taskId: "task-1", revision: 0, kind: "completed", priority: 2, text: "Result" });
  };
  return { database, door, journal, notifier, delivery, turns, wakes, telegram, stream, say, task };
}

test.each([
  { name: "no stream despite a recent owner line", open: false, minutesAgo: 2, target: "telegram" },
  { name: "a space stream and a two-minute-old owner line", open: true, minutesAgo: 2, target: "chat" },
  { name: "a space stream and a six-minute-old owner line", open: true, minutesAgo: 6, target: "telegram" },
  { name: "a recent silent reply after a stale owner line", open: true, minutesAgo: 6, full: "  [SILENT]", target: "telegram" },
  { name: "a recent blank reply after a stale owner line", open: true, minutesAgo: 6, full: "  ", target: "telegram" },
  { name: "recent text in full after a stale owner line", open: true, minutesAgo: 6, full: "A reply", target: "chat" },
])("a chat task is told in $target with $name", async ({ open, minutesAgo, full, target }) => {
  const s = await setup();
  if (open) await s.stream("space");
  expect(s.door.chatPort() !== undefined).toBe(open);
  await s.say(minutesAgo, "owner_said", { text: "Check the task." });
  if (full !== undefined) await s.say(1, "agent_said", { full });
  const row = await s.task();
  await s.delivery.take();

  expect(s.turns).toEqual([target]);
  expect(s.telegram).toEqual(target === "telegram" ? ["The result is ready."] : []);
  expect((await s.notifier.get(row.id))?.status).toBe("acknowledged");
});

test("chat can be the owner's last conversation for a task started elsewhere", async () => {
  const s = await setup();
  await s.stream("space");
  await s.say(2, "owner_said", { text: "Here on the page." });
  await s.task("device");
  await s.delivery.take();
  expect(s.turns).toEqual(["chat"]);
});

test("a chat wake retakes the pending result for Telegram after its last stream closes mid-turn", async () => {
  const chatStarted = Promise.withResolvers<void>();
  const allowChat = Promise.withResolvers<void>();
  const telegramStarted = Promise.withResolvers<void>();
  const allowTelegram = Promise.withResolvers<void>();
  const s = await setup((conv) => {
    if (conv === "chat") {
      chatStarted.resolve();
      return allowChat.promise;
    }
    telegramStarted.resolve();
    return allowTelegram.promise;
  });
  const chat = await s.stream("chat");
  await s.say(2, "owner_said", { text: "Check the task." });
  const row = await s.task();
  const first = s.delivery.take();
  try {
    await chatStarted.promise;
    chat.close();
    allowChat.resolve();
    await first;
    expect(await s.database.get("SELECT json_extract(payload, '$.message') AS message FROM ha_events WHERE conv = 'chat' AND kind = 'turn_failed'"))
      .toEqual({ message: "no port" });
    await telegramStarted.promise;
    expect((await s.notifier.get(row.id))?.status).toBe("pending");
    expect(s.telegram).toEqual([]);
  } finally {
    allowChat.resolve();
    allowTelegram.resolve();
    await Promise.all(s.wakes);
  }
  expect(s.turns).toEqual(["chat", "telegram"]);
  expect(s.telegram).toEqual(["The result is ready."]);
  expect((await s.notifier.get(row.id))?.status).toBe("acknowledged");
  expect(await s.database.all("SELECT conv, json_extract(payload, '$.row') AS row FROM ha_events WHERE kind = 'delivery'"))
    .toEqual([{ conv: "telegram", row: row.id }]);
});

test.each([
  { name: "a wake send with no port fails with no port", turnError: undefined },
  { name: "a wake turn that fails before sending retains its own error", turnError: "turn failed after room left" },
])("$name and retakes the device result to the owner's last conversation", async ({ turnError }) => {
  let devicePresent = true;
  const voice = { async send() { throw new Error("the room has left"); } };
  const chatStarted = Promise.withResolvers<void>();
  const s = await setup(async (conv) => {
    if (conv === "device") {
      devicePresent = false;
      if (turnError !== undefined) throw new Error(turnError);
    }
    if (conv === "chat") chatStarted.resolve();
  }, { get device() { return devicePresent ? voice : undefined; } });
  const chat = await s.stream("chat");
  await s.journal.add({ conv: "device", kind: "owner_said", payload: { text: "Start the task here." } });
  await s.say(0, "owner_said", { text: "I'm on the page now." });
  const row = await s.task("device");
  await s.delivery.take();
  await chatStarted.promise;
  await Promise.all(s.wakes);

  expect(await s.database.get("SELECT json_extract(payload, '$.message') AS message FROM ha_events WHERE conv = 'device' AND kind = 'turn_failed'"))
    .toEqual({ message: turnError ?? "no port" });
  chat.close();
  expect(await chat.response.text()).toContain('event: partial\ndata: {"speaker":"butler","text":"The result is ready."}');
  expect(s.turns).toEqual(["device", "chat"]);
  expect(s.telegram).toEqual([]);
  expect((await s.notifier.get(row.id))?.status).toBe("acknowledged");
  expect(await s.database.all("SELECT conv, json_extract(payload, '$.row') AS row FROM ha_events WHERE kind = 'delivery'"))
    .toEqual([{ conv: "chat", row: row.id }]);
});

test("a wake send that failed with no port is retaken when chat reopens before the pass ends", async () => {
  const retried = Promise.withResolvers<void>();
  const s = await setup(async () => retried.resolve());
  const chat = await s.stream("chat");
  await s.say(2, "owner_said", { text: "Check the task." });
  const row = await s.task();
  const reopened = new AbortController();
  try {
    await expect(s.delivery.runWake("chat", [row.id], async function* () {
      chat.close();
      yield "The first attempt lost its port.";
    }, async () => ({
      release: () => { s.door.stream("chat", 0, reopened.signal); },
    }))).rejects.toThrow("no port");
    expect(s.door.chatPort()).toBeDefined();
    await retried.promise;
    await Promise.all(s.wakes);
    expect(s.turns).toEqual(["chat"]);
    expect(s.telegram).toEqual([]);
    expect((await s.notifier.get(row.id))?.status).toBe("acknowledged");
    expect(await s.database.all("SELECT conv, json_extract(payload, '$.row') AS row FROM ha_events WHERE kind = 'delivery'"))
      .toEqual([{ conv: "chat", row: row.id }]);
  } finally {
    reopened.abort();
  }
});

test("a named note reaches the chat stream and is kept as the butler's line without a turn", async () => {
  const s = await setup();
  const chat = await s.stream("chat");
  const space = await s.stream("space");
  const text = "The report is ready.\nTwo items need a look.";
  const row = await s.notifier.enqueue({ id: "note-1", taskId: "note:self:1", revision: 0, kind: "note", priority: 2, conv: "chat", text });
  await s.journal.add({ conv: "self", kind: "note", payload: { row: row.id, to: "chat", text } });
  await s.delivery.take();

  chat.close();
  expect(s.door.chatPort()).toBeDefined();
  space.close();
  expect(s.door.chatPort()).toBeUndefined();
  expect(await chat.response.text()).toContain(`event: partial\ndata: ${JSON.stringify({ speaker: "butler", text })}\n\nevent: idle\ndata: ${JSON.stringify({ reason: "completed" })}\n\n`);
  expect(await space.response.text()).toBe(": open\n\n");
  expect(s.turns).toEqual([]);
  expect(s.telegram).toEqual([]);
  expect((await s.journal.lines("chat", {}, 4000)).rows.filter(({ kind }) => kind === "agent_said")).toMatchObject([{ kind: "agent_said", text }]);
  expect((await s.notifier.get(row.id))?.status).toBe("acknowledged");
});
