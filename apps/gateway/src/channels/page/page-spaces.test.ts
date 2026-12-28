// Purpose: proves the page's space routes. The add route (k-pagespace-1) opens a thread by the owner's name through the call a
// Telegram topic and `post_note` make — the created space listed at once, the same name refused with a 409, the name
// rule's own refusal, a body with no name, the `openedThrough` listener told once, and the page's token still first. The
// rename route (k-spaceid-1) changes the name and nothing that names the space by its key: lines, tasks, members, model,
// folder and topic stay, the agent's texts name it thread:<new>, the old name opens a new space, and a failure keeps both names.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { outputText } from "../../agent/conversation-fixture";
import { readThread } from "../../agent/persona";
import { createConversationRead } from "../../coordinator/conversation-read";
import { createJournal, type Conv } from "../../coordinator/journal";
import { createPostNote } from "../../coordinator/post-note";
import { createThreads, THREAD_NAME_RULE, type Threads } from "../../coordinator/threads";
import { openDb, type OpenedDb } from "../../db/open";
import { createNotifier } from "../../reach/notify";
import type { Notification } from "../../types";
import { createTopics } from "../telegram/telegram-topics";
import { createConversationsDoor, handleConversationsRequest, type ConversationsDoor } from "./conversations";
import { startGateway, tokenInPage, type GatewayState, type TurnLike } from "./gateway";

const AT = Date.parse("2026-11-30T10:00:00Z");

const EMPTY_STATE: GatewayState = {
  voice: "IDLE",
  tasks: [],
  requests: [],
  notifications: [],
  oralApproval: null,
  history: { day: "2026-11-30", timeZone: "UTC", approvals: [], tasks: [] },
  notes: null,
};

const opened: OpenedDb[] = [];
const roots: string[] = [];
afterEach(async () => {
  for (const db of opened.splice(0)) await db.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/**
 * The door over an in-memory database with the migrations, as `wiring/channels.ts` builds it, with the real notifier, a
 * temp persona directory and a recording announce hook and stage; a space's route starts no turn.
 */
async function fixture() {
  const db = await openDb(":memory:");
  opened.push(db);
  const personaDir = mkdtempSync(join(tmpdir(), "ha-page-spaces-"));
  roots.push(personaDir);
  const journal = createJournal(db.database, () => AT);
  const threads: Threads = createThreads(db.database, () => AT);
  await threads.load();
  const notifier = createNotifier({ database: db.database, now: () => AT, quiet: { start: "22:00", end: "08:00", timeZone: "UTC" } });
  const announced: Notification[] = [];
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  const door = createConversationsDoor({
    spaces: { personaDir, notifier, announce: (row) => { announced.push(row); }, onStage: (stage, fields) => { stages.push({ stage, fields }); } },
    intake: {
      owner: () => {
        throw new Error("a space's route starts no turn");
      },
      abort: async () => {},
    },
    threads, journal, database: db.database, now: () => AT, ownerWords: (text) => text,
  });
  return { db, door, threads, journal, notifier, personaDir, announced, stages };
}

const call = (url: URL, door: ConversationsDoor, init?: RequestInit): Promise<Response> =>
  handleConversationsRequest(new Request(url, init), url, door, () => {});

/** One `POST /api/conversations/spaces` with a JSON body. */
const postSpace = (body: string, door: ConversationsDoor): Promise<Response> =>
  call(new URL("http://127.0.0.1:8787/api/conversations/spaces"), door, { method: "POST", body });

/** The page's list, which `GET /api/conversations` answers. */
const listed = async (door: ConversationsDoor): Promise<string[]> => {
  const answer = await call(new URL("http://127.0.0.1:8787/api/conversations"), door);
  const body = await answer.json() as { conversations: { conv: string }[] };
  return body.conversations.map((conversation) => conversation.conv);
};

test("the owner's new name gives 201 and the list holds the space at once", async () => {
  // Purpose: prove the route opens the thread and answers its conversation, with no folder made and no turn started.
  const { door } = await fixture();
  const answer = await postSpace(JSON.stringify({ name: "法语" }), door);
  expect(answer.status).toBe(201);
  expect(await answer.json()).toEqual({ conv: "thread:id:1" });
  expect(await listed(door)).toEqual(["thread:id:1"]);
});

test("the same name again is a 409 that says which name exists", async () => {
  // Purpose: prove a name already open is refused rather than opened twice, so the space's address never moves.
  const { door } = await fixture();
  expect((await postSpace(JSON.stringify({ name: " 法语 " }), door)).status).toBe(201);
  const again = await postSpace(JSON.stringify({ name: "法语" }), door);
  expect(again.status).toBe(409);
  expect(await again.text()).toBe("a space named 法语 exists");
  expect(await listed(door)).toEqual(["thread:id:1"]);
});

test("a name the thread name rule breaks is a 400 with the rule", async () => {
  // Purpose: prove the host checks the owner's name against the one rule and shows it, and opens nothing.
  const { door } = await fixture();
  const refused = await postSpace(JSON.stringify({ name: "../x" }), door);
  expect(refused.status).toBe(400);
  expect(await refused.text()).toBe(THREAD_NAME_RULE);
  expect(await listed(door)).toEqual([]);
});

test("a body with no name, or a name that is no string, is a 400", async () => {
  // Purpose: prove the route refuses a body it cannot read a name from before any space is opened.
  const { door } = await fixture();
  for (const body of ["{}", JSON.stringify({ name: 5 }), "{", "[]"]) {
    const refused = await postSpace(body, door);
    expect(refused.status).toBe(400);
  }
  expect(await (await postSpace("{}", door)).text()).toBe("name is a string");
  expect(await listed(door)).toEqual([]);
});

test("the openedThrough listener hears the new space once, as for every opened thread", async () => {
  // Purpose: prove `apply` reaches the one listener (k-tgopen-1), so the Telegram channel makes the space's topic.
  const { door, threads } = await fixture();
  const heard: string[] = [];
  threads.openedThrough((conv) => heard.push(conv));
  await postSpace(JSON.stringify({ name: "法语" }), door);
  expect((await postSpace(JSON.stringify({ name: "法语" }), door)).status).toBe(409);
  expect(heard).toEqual(["thread:id:1"]);
});

test("without the page's token the space route is a 403", async () => {
  // Purpose: prove `gateway.ts` puts the new route behind the token check every `/api/conversations` route has.
  const { door } = await fixture();
  const gateway = startGateway({
    port: 0,
    conversations: door,
    createTurn: (): TurnLike => ({ onFrame: () => {}, onPlaybackAck: () => {}, onDisconnect: () => {}, stopReply: () => {} }),
    state: async () => EMPTY_STATE,
    onClientState: () => {},
    onNotificationAck: () => {},
  });
  try {
    const base = `http://127.0.0.1:${gateway.port}`;
    const body = JSON.stringify({ name: "法语" });
    const noToken = await fetch(`${base}/api/conversations/spaces`, { method: "POST", body });
    expect(noToken.status).toBe(403);
    expect(await noToken.text()).toBe("token required");
    const token = tokenInPage(await (await fetch(`${base}/`)).text());
    const allowed = await fetch(`${base}/api/conversations/spaces?token=${token}`, { method: "POST", body });
    expect(allowed.status).toBe(201);
  } finally {
    await gateway.stop();
  }
});

/** One `POST /api/conversations/spaces/rename` with a JSON body. */
const postRename = (body: unknown, door: ConversationsDoor): Promise<Response> =>
  call(new URL("http://127.0.0.1:8787/api/conversations/spaces/rename"), door, { method: "POST", body: JSON.stringify(body) });

/** A space the owner added, with a file that names a model and a member, a line in its history and a task started in it. */
async function spaceWithWork(f: Awaited<ReturnType<typeof fixture>>, name: string): Promise<Conv> {
  const conv = (await (await postSpace(JSON.stringify({ name }), f.door)).json() as { conv: Conv }).conv;
  mkdirSync(join(f.personaDir, "threads"), { recursive: true });
  writeFileSync(join(f.personaDir, "threads", `${name}.md`), "model: magpie/auto/x\nmembers: tutor\n\nPractise every day.\n");
  await f.journal.add({ kind: "owner_said", conv, payload: { text: "今天学了十个词" } });
  await f.db.database.run(
    `INSERT INTO ha_tasks (id, project, request_key, objective, constraints, acceptance, state, executor, created_at, conv)
     VALUES ('t-1', 'demo', 'key-1', 'make flash cards', '[]', '[]', 'running', 'pi', ?, ?)`,
    AT, conv,
  );
  return conv;
}

/** The agent's tools over the same database and threads: a note, and a read of a conversation. */
function agentTools(f: Awaited<ReturnType<typeof fixture>>) {
  const api = (callId: string, conv: Conv) => ({ callId, conversationId: f.threads.conversationId(conv) }) as unknown as ToolExecutionApi;
  const note = createPostNote({ database: f.db.database, notifier: f.notifier, threads: f.threads, announce: () => {}, now: () => AT, timeZone: "UTC" });
  const read = createConversationRead({ database: f.db.database, threads: f.threads, timeZone: "UTC" });
  return {
    note: async (callId: string, from: Conv, to: string, text: string) => outputText(await note.execute({ to, text }, api(callId, from), BACKGROUND_CONTEXT)),
    read: async (conversation: string) => outputText(await read.execute({ conversation }, api("r", "self"), BACKGROUND_CONTEXT)),
  };
}

test("a rename keeps the space's lines, task, members, model, folder and topic, and the agent's texts name it thread:<new> (k-spaceid-1)", async () => {
  // Purpose: prove a rename changes the name and nothing that names the space by its key, moves its file, keeps its folder, and tells self once.
  const f = await fixture();
  const conv = await spaceWithWork(f, "法语");
  const topics = createTopics({ database: f.db.database, threads: f.threads });
  await topics.load();
  await topics.bind(conv as `thread:${string}`, 280315);
  const renamed: string[] = [];
  f.threads.renamedThrough((key) => void renamed.push(key));

  const answer = await postRename({ conv, name: "French" }, f.door);
  expect(answer.status).toBe(200);
  expect(await answer.json()).toEqual({ conv, name: "French" });
  // The key, its line and its task stay; the list shows the new name.
  expect((await (await call(new URL("http://127.0.0.1:8787/api/conversations"), f.door)).json() as { conversations: { conv: string; name: string }[] })
    .conversations.map((one) => [one.conv, one.name])).toEqual([[conv, "French"]]);
  expect((await f.door.lines(conv as `thread:${string}`, {})).lines.map((line) => line.text)).toEqual(["今天学了十个词"]);
  expect(await f.db.database.all("SELECT id, conv FROM ha_tasks")).toEqual([{ id: "t-1", conv }]);
  // The file moved with its model and members, and its folder stays workspace/法语/.
  expect(existsSync(join(f.personaDir, "threads", "法语.md"))).toBe(false);
  expect(readThread(f.personaDir, "French")).toEqual({ model: { provider: "magpie", model: "auto/x" }, folder: "法语", members: ["tutor"], text: "Practise every day." });
  // The topic is kept by the key: a restart's index finds the same topic for the same conversation.
  const again = createTopics({ database: f.db.database, threads: f.threads });
  await again.load();
  expect(again.live(conv)).toBe(280315);
  expect(renamed).toEqual([conv]);
  // One self input of facts, announced; one stage line.
  const self = await f.db.database.all<{ conv: string; kind: string; payload: string }>("SELECT conv, kind, payload FROM ha_notifications");
  expect(self.map((row) => [row.conv, row.kind, JSON.parse(row.payload).text])).toEqual([["self", "self_input",
    "The owner renamed your space thread:法语 to thread:French on the page. Its lines, members, model and folder stay; a note to thread:法语 would open a new space."]]);
  expect(f.announced).toHaveLength(1);
  expect(f.stages).toEqual([{ stage: "space_rename", fields: { id: conv, from: "法语", to: "French", status: "renamed" } }]);
  // The next turn's inputs name thread:French: a note from the space, and a read of it.
  const tools = agentTools(f);
  expect(await tools.note("1:1", conv, "telegram", "x")).toBe("applied: the note is queued for telegram.");
  expect((await f.notifier.get(`note-${conv}-1:1`))?.text).toStartWith("[note] You wrote this in your conversation thread:French,");
  expect((await tools.read("thread:French")).split("\n")[0]).toStartWith("thread:French: lines #");
});

test("after a rename post_note to thread:<new> reaches the same key, thread:<old> opens a new space, and a key is refused (k-spaceid-1)", async () => {
  // Purpose: prove the agent addresses a space by its name now, the old name is free, and a key that leaked into a text addresses nothing.
  const f = await fixture();
  const conv = await spaceWithWork(f, "法语");
  expect((await postRename({ conv, name: "French" }, f.door)).status).toBe(200);
  const tools = agentTools(f);
  expect(await tools.note("2:1", "self", "thread:French", "继续")).toBe("applied: the note is queued for thread:French.");
  expect((await f.notifier.get("note-self-2:1"))?.conv).toBe(conv);
  expect(await tools.note("2:2", "self", "thread:法语", "旧名")).toBe("applied: the note is queued for thread:法语.");
  const fresh = f.threads.keyOf("法语");
  expect(fresh).toBe("thread:id:2");
  expect((await f.notifier.get("note-self-2:2"))?.conv).toBe(fresh);
  expect(await tools.read(conv)).toBe(`refused: ${THREAD_NAME_RULE}.`);
  expect(await tools.note("2:3", "self", conv, "x")).toBe(`refused: ${THREAD_NAME_RULE}.`);
});

test("a rename refuses an unknown conv, a broken name and a name in use, and its own name is a 200 with no change (k-spaceid-1)", async () => {
  // Purpose: prove the route's statuses: 400 for a conv that is no space or a name the rule breaks, 409 for a name another space has.
  const f = await fixture();
  const conv = await spaceWithWork(f, "法语");
  await postSpace(JSON.stringify({ name: "面试" }), f.door);
  expect((await postRename({ conv: "thread:法语", name: "French" }, f.door)).status).toBe(400);
  expect((await postRename({ conv: "chat", name: "French" }, f.door)).status).toBe(400);
  const broken = await postRename({ conv, name: "a:b" }, f.door);
  expect([broken.status, await broken.text()]).toEqual([400, THREAD_NAME_RULE]);
  expect((await postRename({ conv }, f.door)).status).toBe(400);
  const taken = await postRename({ conv, name: "面试" }, f.door);
  expect([taken.status, await taken.text()]).toEqual([409, "a space named 面试 exists"]);
  const same = await postRename({ conv, name: " 法语 " }, f.door);
  expect([same.status, await same.json()]).toEqual([200, { conv, name: "法语" }]);
  expect(await f.db.database.all("SELECT name FROM ha_threads ORDER BY id")).toEqual([{ name: "法语" }, { name: "面试" }]);
  expect(await f.db.database.all("SELECT id FROM ha_notifications")).toEqual([]);
  expect(f.stages).toEqual([]);
});

test("a failed file move leaves both names as they were and writes the failure's stage line (k-spaceid-1)", async () => {
  // Purpose: prove the row's rename and the self input roll back when the file cannot move, so the table and the file keep the old name.
  const f = await fixture();
  const conv = await spaceWithWork(f, "法语");
  // A file the agent wrote under the new name, for no space: the move refuses to overwrite it.
  writeFileSync(join(f.personaDir, "threads", "French.md"), "my own notes\n");
  const failed = await postRename({ conv, name: "French" }, f.door);
  expect(failed.status).toBe(500);
  expect(await failed.text()).toBe("the rename failed: threads/French.md exists");
  expect(await f.db.database.all("SELECT name FROM ha_threads")).toEqual([{ name: "法语" }]);
  expect(f.threads.label(conv)).toBe("thread:法语");
  expect(f.threads.keyOf("French")).toBeUndefined();
  expect(readFileSync(join(f.personaDir, "threads", "法语.md"), "utf8")).toContain("Practise every day.");
  expect(readFileSync(join(f.personaDir, "threads", "French.md"), "utf8")).toBe("my own notes\n");
  expect(await f.db.database.all("SELECT id FROM ha_notifications")).toEqual([]);
  expect(f.announced).toEqual([]);
  expect(f.stages).toEqual([{ stage: "space_rename", fields: { id: conv, from: "法语", to: "French", status: "failed", message: "threads/French.md exists" } }]);
});
