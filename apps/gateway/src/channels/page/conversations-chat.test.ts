// Proves the page sends chat messages through text intake, exposes their history and attention, and lists only threads.
import { afterEach, expect, mock, test } from "bun:test";
import type { TurnInput } from "../../controller/turn";
import { createIntake } from "../../coordinator/intake";
import { createJournal } from "../../coordinator/journal";
import { createThreads } from "../../coordinator/threads";
import { openDb, type OpenedDb } from "../../db/open";
import { createConversationsDoor, handleConversationsRequest, PAGE_TEXT_TAG } from "./conversations";

const opened: OpenedDb[] = [];
afterEach(async () => {
  for (const db of opened.splice(0)) await db.close();
});

async function setup() {
  const db = await openDb(":memory:");
  opened.push(db);
  const now = () => 1000;
  const journal = createJournal(db.database, now);
  const threads = createThreads(db.database, now);
  const turns: TurnInput[] = [];
  const firstStarted = Promise.withResolvers<void>();
  const releaseFirst = Promise.withResolvers<void>();
  const idle = Promise.withResolvers<void>();
  const judge = mock(() => ({ hears: false, decision: Promise.resolve({ silent: false, woken: true }) }));
  const intake = createIntake({ journal, judge, async *talk(input) {
    turns.push(input);
    if (input.text === "First question") {
      firstStarted.resolve();
      await releaseFirst.promise;
    }
    yield "A text reply.";
  } });
  intake.wakeThrough({ runWake: async () => {}, onOwnerIdle: async () => idle.resolve() });
  const abort = mock(intake.abort);
  const members = mock(() => []);
  const door = createConversationsDoor({ spaces: { personaDir: "/nonexistent", notifier: { enqueue: () => { throw new Error("no rename here"); } }, announce: () => {}, onStage: () => {} }, intake: { owner: intake.owner, abort }, journal, threads, database: db.database, now, ownerWords: (text) => text, members });
  const request = (path: string, body?: object) => {
    const url = new URL(`http://localhost/api/conversations${path}`);
    const init = body === undefined ? undefined : { method: "POST", body: JSON.stringify(body) };
    return handleConversationsRequest(new Request(url, init), url, door, () => {});
  };
  return { db, journal, threads, turns, firstStarted, releaseFirst, idle, judge, abort, members, request };
}

test("chat sends enter intake with the page tag and queue as brain text turns", async () => {
  const s = await setup();
  try {
    const first = await s.request("/send", { conv: "chat", text: " First question " });
    expect(first.status).toBe(202);
    expect(await first.json()).toEqual({ seq: 1 });
    await s.firstStarted.promise;

    const second = await s.request("/send", { conv: "chat", text: "Second question" });
    expect(second.status).toBe(202);
    expect(await second.json()).toEqual({ seq: 2 });
    expect(s.turns).toHaveLength(1);
  } finally {
    s.releaseFirst.resolve();
  }
  await s.idle.promise;
  expect(s.turns.map(({ conv, text, tag, mouth, spoken }) => ({ conv, text, tag, mouth, spoken }))).toEqual([
    { conv: "chat", text: "First question", tag: PAGE_TEXT_TAG, mouth: undefined, spoken: undefined },
    { conv: "chat", text: "Second question", tag: PAGE_TEXT_TAG, mouth: undefined, spoken: undefined },
  ]);
  expect(s.judge).not.toHaveBeenCalled();
});

test("chat refuses a send with to before looking up members or entering intake", async () => {
  const s = await setup();
  const response = await s.request("/send", { conv: "chat", text: "Hello", to: ["butler"] });
  expect(response.status).toBe(400);
  expect(await response.text()).toBe("chat has no members: a bot speaks in a space");
  expect(s.members).not.toHaveBeenCalled();
  expect(s.turns).toEqual([]);
  expect((await s.journal.lines("chat", {}, 100)).rows).toEqual([]);
});

test("lines and stop address chat while GET /api/conversations lists threads only", async () => {
  const s = await setup();
  const thread = await s.db.database.transaction((tx) => s.threads.open("French", tx));
  thread.apply();
  const seq = await s.journal.add({ kind: "owner_said", conv: "chat", payload: { text: "Hello" } });

  const lines = await s.request("/lines?conv=chat");
  expect(lines.status).toBe(200);
  expect(await lines.json()).toMatchObject({ lines: [{ seq, kind: "owner_said", text: "Hello" }] });
  expect((await s.request("/stop", { conv: "chat" })).status).toBe(204);
  expect(s.abort).toHaveBeenCalledWith("chat");
  const list = await s.request("");
  expect(list.status).toBe(200);
  expect(await list.json()).toEqual({ conversations: [{ conv: thread.conv, name: "French", lastSeq: 0, last: null, members: [] }] });
});

test("attention can include a task started in chat", async () => {
  const s = await setup();
  await s.db.database.run(
    `INSERT INTO ha_tasks (id, project, request_key, objective, constraints, acceptance, state, created_at, conv, started_via)
     VALUES ('task-1', 'fixture', 'task-1', 'fixture work', '[]', '[]', 'needs_attention', 1000, 'chat', 'telegram')`,
  );
  const attention = await s.request("/attention");
  expect(attention.status).toBe(200);
  expect(await attention.json()).toMatchObject({ tasks: [{ id: "task-1", conv: "chat" }] });
});

test("a page send's clientMsgId is kept in its owner_said line, given back by lines and the stream, and never reaches the turn", async () => {
  // Purpose: prove the page can claim its own send by id (k-webuiledger-1) without the id entering the model's input.
  const s = await setup();
  s.releaseFirst.resolve();
  const sent = await s.request("/send", { conv: "chat", text: "Hello", clientMsgId: "send-1" });
  expect(sent.status).toBe(202);
  const { seq } = (await sent.json()) as { seq: number };
  await s.idle.promise;
  const lines = (await (await s.request("/lines?conv=chat")).json()) as { lines: Record<string, unknown>[] };
  expect(lines.lines.find((line) => line.seq === seq)).toMatchObject({ kind: "owner_said", text: "Hello", clientMsgId: "send-1" });
  expect(lines.lines.filter((line) => line.kind === "agent_said").every((line) => line.clientMsgId === undefined)).toBe(true);
  expect(s.turns.map((turn) => turn.text)).toEqual(["Hello"]);
  expect(JSON.stringify(s.turns)).not.toContain("send-1");
  const stream = await s.request(`/stream?conv=chat&after=${seq - 1}`);
  const reader = stream.body!.getReader();
  let text = "";
  while (!text.includes("event: line")) text += new TextDecoder().decode((await reader.read()).value);
  await reader.cancel();
  expect(text).toContain('"clientMsgId":"send-1"');
});

test("a clientMsgId that is empty, longer than 128 characters or not a string is ignored and the send goes on", async () => {
  // Purpose: prove the id is optional and bounded at the boundary, so an older or odd page still sends.
  const s = await setup();
  s.releaseFirst.resolve();
  for (const clientMsgId of ["", "x".repeat(129), 42]) {
    const sent = await s.request("/send", { conv: "chat", text: "Hi", clientMsgId });
    expect(sent.status).toBe(202);
  }
  const ok = await s.request("/send", { conv: "chat", text: "Hi", clientMsgId: "y".repeat(128) });
  expect(ok.status).toBe(202);
  const { rows } = await s.journal.lines("chat", {}, 100_000, ["owner_said"]);
  expect(rows.map((row) => row.clientMsgId)).toEqual([undefined, undefined, undefined, "y".repeat(128)]);
});
