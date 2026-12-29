// Purpose: unified recall ranks indexed note lines, journal lines, stored turns and tasks, by scope, without a model.
import { afterEach, expect, test } from "bun:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { Conv } from "../coordinator/journal";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../db/open";
import { createMemoryActions } from "./memory";

const NOW = Date.parse("2026-11-07T12:00:00Z");
const DAY_MS = 86_400_000;
const ZONE = "America/Toronto";
const fixtures: { root: string; db: Awaited<ReturnType<typeof openDb>> }[] = [];
afterEach(async () => {
  for (const { root, db } of fixtures.splice(0)) {
    await db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "homeagent-memory-search-"));
  const db = await openDb(":memory:");
  fixtures.push({ root, db });
  await SqliteStorage.open(db.database);
  const personaDir = join(root, "home");
  const memoryDir = join(personaDir, "memory");
  mkdirSync(memoryDir, { recursive: true });
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  const threadNames = new Map<string, string>();
  const actions = createMemoryActions({
    label: (conv: string) => threadNames.has(conv) ? `thread:${threadNames.get(conv)}` : conv,
    convOf: (id) => convs.get(Number(id)),
    personaDir, runDir: root, database: db.database, timeZone: ZONE, envValues: () => [], now: () => new Date(NOW),
    onStage: (stage, fields) => { stages.push({ stage, fields }); },
  });
  // Tool calls carry a conversation id; these stand for page, self and the thread made by `thread`.
  const convs = new Map<number, Conv>([[-1, "page"], [-4, "self"]]);
  let id = 0;
  return {
    root, personaDir, memoryDir, stages, search: actions.search, actions, database: db.database,
    /** A thread row named `name`; its conversation id in a search is -1001. */
    thread: async (name: string) => {
      await db.database.run("INSERT INTO ha_threads (id, name, created_at) VALUES (1, ?, 0)", name);
      threadNames.set("thread:id:1", name);
      convs.set(-1001, "thread:id:1");
    },
    write: (rel: string, text: string, at = NOW) => {
      mkdirSync(join(root, rel, ".."), { recursive: true });
      writeFileSync(join(root, rel), text);
      utimesSync(join(root, rel), new Date(at), new Date(at));
    },
    note: (file: string, text: string, at = NOW) => {
      writeFileSync(join(memoryDir, file), text);
      utimesSync(join(memoryDir, file), new Date(at), new Date(at));
    },
    turn: (text: string, at = NOW, role: "user" | "assistant" = "user") => {
      id++;
      return db.database.run(
        "INSERT INTO entries (id, conversation_id, head, commit_seq, record) VALUES (?, 1, NULL, ?, ?)",
        id, id, JSON.stringify({
          id, conversationId: 1, kind: `pi.${role}`,
          model: [{ role, content: role === "user" ? text : [{ type: "text", text }], timestamp: at }],
        }),
      );
    },
    task: (objective: string, at = NOW) => {
      id++;
      return db.database.run(
        `INSERT INTO ha_tasks (id, project, request_key, objective, constraints, acceptance, state, revision, created_at)
         VALUES (?, 'demo', ?, ?, '[]', '[]', 'running', 1, ?)`,
        `t-${id}`, `rk-${id}`, objective, at,
      );
    },
    event: (kind: string, conv: string | null, payload: Record<string, unknown>, at = NOW) =>
      db.database.run(
        "INSERT INTO ha_events (at, kind, conv, task, payload) VALUES (?, ?, ?, NULL, ?)",
        at, kind, conv, JSON.stringify(payload),
      ),
  };
}

// Purpose: a query of two Chinese words ranks the note line holding both above a line holding one.
test("a query of two Chinese words ranks the note line holding both above a line holding one", async () => {
  const f = await fixture();
  f.note("2026-11-01.md", "\n面试\n\n求职面试\n", NOW - DAY_MS);
  f.note("INDEX.md", "求职面试");
  writeFileSync(join(f.personaDir, "SOUL.md"), "求职面试");
  symlinkSync(join(f.personaDir, "SOUL.md"), join(f.memoryDir, "link.md"));
  expect(await f.search("求职 面试")).toEqual([
    "memory/2026-11-01.md:4 2026-11-06: 求职面试",
    "memory/2026-11-01.md:2 2026-11-06: 面试",
  ]);
  expect(await f.search("!!!")).toEqual([]);
  expect(await f.search("the and")).toEqual([]);
  expect(await f.search("missing")).toEqual([]);
});

// Purpose: one list ranks a note line, a turn and a task objective, best first.
test("one list ranks a note line, a turn and a task objective, best first", async () => {
  const f = await fixture();
  f.note("2026-11-01.md", "alpha beta gamma");
  await f.turn("alpha beta", NOW - DAY_MS, "assistant");
  await f.task("alpha", NOW);
  expect(await f.search("alpha beta gamma")).toEqual([
    "memory/2026-11-01.md:1 2026-11-07: alpha beta gamma",
    "turn 2026-11-06: alpha beta",
    "task 2026-11-07: alpha",
  ]);
  const first = f.stages[0]!;
  expect(first.stage).toBe("memory_search");
  expect(first.fields).toMatchObject({ hits: 3, notes: 1, lines: 0, turns: 1, tasks: 1 });
  expect(first.fields?.ms).toBeGreaterThanOrEqual(0);
  await f.search("missing");
  expect(f.stages.at(-1)?.fields).toMatchObject({ hits: 0, notes: 0, lines: 0, turns: 0, tasks: 0 });
});

// Purpose: a turn's excerpt contains a matched term that sits past its first 200 characters.
test("a turn's excerpt contains a matched term that sits past its first 200 characters", async () => {
  const f = await fixture();
  await f.turn(`${"earlier ".repeat(60)}面试 ${"later ".repeat(60)}`);
  const [hit] = await f.search("面试");
  expect(hit).toContain("面试");
  expect(hit!.slice("turn 2026-11-07: ".length)).toHaveLength(200);
  // English singular forms use the same tokenizer for ranking and excerpt placement.
  await f.turn(`${"earlier ".repeat(60)}searches ${"later ".repeat(60)}`);
  expect((await f.search("search"))[0]).toContain("searches");
});

// Purpose: a host-made input ([wake], [routine], [task report], [handoff], [dream]) is never a hit.
test("a host-made input ([wake], [routine], [task report], [handoff], [dream]) is never a hit", async () => {
  const f = await fixture();
  for (const prefix of ["[wake]", "[routine morning]", "[task report]", "[handoff]", "[dream]"]) {
    await f.turn(`${prefix} needle`);
  }
  expect(await f.search("needle")).toEqual([]);
  await f.turn("needle");
  await f.turn("[wake] needle", NOW, "assistant");
  await f.turn("quoted [wake] needle");
  expect(await f.search("needle")).toHaveLength(3);
});

// Purpose: days bounds turns and tasks and never note files.
test("days bounds turns and tasks and never note files", async () => {
  const f = await fixture();
  f.note("2020-01-01.md", "needle", NOW - 1000 * DAY_MS);
  await f.turn("needle", NOW - 40 * DAY_MS);
  await f.task("needle", NOW - 300 * DAY_MS);
  await f.turn("needle", NOW - 400 * DAY_MS);
  await f.task("needle", NOW - 400 * DAY_MS);
  expect(await f.search("needle")).toEqual(["memory/2020-01-01.md:1 2024-02-11: needle"]);
  expect(await f.search("needle", 60)).toHaveLength(2);
  expect(await f.search("needle", 365)).toHaveLength(3);
  expect(await f.search("needle", 400)).toHaveLength(3);
  expect(await f.search("needle", 1)).toHaveLength(1);
});

// Purpose: equal ranks are newer first, dates use the owner's zone, and hit and excerpt caps hold.
test("equal ranks use recency, local dates and bounded results", async () => {
  const f = await fixture();
  const at = Date.parse("2026-11-05T02:00:00Z");
  f.note("topic.md", "needle", at - 1000);
  await f.turn("needle", at);
  await f.task("needle", at + 1000);
  expect(await f.search("needle")).toEqual([
    "task 2026-11-04: needle",
    "turn 2026-11-04: needle",
    "memory/topic.md:1 2026-11-04: needle",
  ]);
  for (let i = 0; i < 25; i++) await f.task(`needle ${i}`, NOW + i);
  expect(await f.search("needle")).toHaveLength(8);
  expect(await f.search("needle", 30, 2)).toHaveLength(2);
  expect(await f.search("needle", 30, 100)).toHaveLength(20);
  f.note("long.md", `lengthy ${"detail ".repeat(60)}`);
  await f.task(`lengthy ${"detail ".repeat(60)}`);
  for (const hit of await f.search("lengthy")) {
    expect(hit.slice(hit.indexOf(": ") + 2)).toHaveLength(200);
  }
});

// Purpose: a two-character Chinese query finds journal conversation lines, each with its conv, line id, day and who.
test("a two-character Chinese query finds journal conversation lines with conv, line id and who", async () => {
  const f = await fixture();
  await f.event("owner_said", "telegram", { text: "明晚我们去餐厅吃饭" }, NOW);
  await f.event("agent_said", "device", { full: "好的，餐厅我已经预订好了" }, NOW - 1000);
  expect(await f.search("餐厅")).toEqual([
    "telegram #1 2026-11-07 owner: 明晚我们去餐厅吃饭",
    "device #2 2026-11-07 you: 好的，餐厅我已经预订好了",
  ]);
  expect(f.stages.at(-1)?.fields).toMatchObject({ hits: 2, lines: 2 });
});

// Purpose: a cut spoken reply is searched by what the owner heard, never by the cut rest.
test("a cut spoken reply is searched by what the owner heard, never by the cut rest", async () => {
  const f = await fixture();
  await f.event("agent_said", "device", { full: "the needle was cut mid-word rest", interrupted: true, heard: "the needle" }, NOW);
  expect(await f.search("needle")).toEqual(["device #1 2026-11-07 you: the needle"]);
  expect(await f.search("mid-word")).toEqual([]);
});

// Purpose: wake, note and task rows are not conversation lines, so the search does not return them.
test("wake, note and task rows with the same word are not returned", async () => {
  const f = await fixture();
  await f.event("wake", "telegram", { text: "needle" }, NOW);
  await f.event("note", "self", { text: "needle" }, NOW);
  await f.event("task_progress", null, { text: "needle" }, NOW);
  expect(await f.search("needle")).toEqual([]);
});

// Purpose: journal lines obey the same day window as turns, and an old entries turn still hits beside them.
test("a journal line older than the window is not returned, and an old entries turn still hits", async () => {
  const f = await fixture();
  await f.event("owner_said", "telegram", { text: "needle" }, NOW - 100 * DAY_MS);
  expect(await f.search("needle")).toEqual([]);
  await f.event("owner_said", "telegram", { text: "needle" }, NOW - DAY_MS);
  await f.turn("needle", NOW);
  expect(await f.search("needle", 60)).toEqual([
    "turn 2026-11-07: needle",
    "telegram #2 2026-11-06 owner: needle",
  ]);
});

// Purpose: each scope reads only its own rows, and the default follows the calling conversation (k-ftssearch-1).
test("scope here, shared, owner and all each read their own rows, and the default follows the conversation", async () => {
  const f = await fixture();
  await f.thread("法语");
  f.note("topic.md", "needle shared note");
  f.write("home/threads/法语.md", "needle thread file");
  f.write("workspace/法语/plan.md", "needle thread folder");
  f.write("workspace/loose/plan.md", "needle unattached folder");
  await f.event("owner_said", "telegram", { text: "needle owner line" });
  await f.event("owner_said", "thread:id:1", { text: "needle thread line" });
  await f.event("agent_said", "self", { full: "needle self line" });
  const texts = async (options: Parameters<typeof f.search>[3]) =>
    (await f.search("needle", 30, 20, options)).map((hit) => hit.slice(hit.indexOf(": ") + 2)).sort();
  const thread = { conversationId: -1001 as ConversationId };
  expect(await texts(thread)).toEqual(["needle shared note", "needle thread file", "needle thread folder", "needle thread line"]);
  expect(await texts({ ...thread, scope: "here" })).toEqual(["needle thread file", "needle thread folder", "needle thread line"]);
  expect(await texts({ ...thread, scope: "shared" })).toEqual(["needle shared note"]);
  expect(await texts({ ...thread, scope: "owner" })).toEqual(["needle owner line"]);
  expect(await texts({ conversationId: -1 as ConversationId })).toEqual(["needle owner line", "needle shared note"]);
  expect(await texts(undefined)).toEqual(["needle owner line", "needle shared note"]);
  const all = ["needle owner line", "needle self line", "needle shared note", "needle thread file", "needle thread folder", "needle thread line"];
  expect(await texts({ conversationId: -4 as ConversationId })).toEqual(all);
  expect(await texts({ scope: "all" })).toEqual(all);
  // A thread's file and folder name their space; the unattached folder is never indexed.
  expect(await f.search("folder", 30, 20, thread)).toEqual(["workspace/法语/plan.md:1 2026-11-07 thread:法语: needle thread folder"]);
  expect(await f.search("unattached", 30, 20, { scope: "all" })).toEqual([]);
});

// Purpose: memory_edit's archive takes a note out of the default search, and include_archived brings it back marked (k-ftssearch-1).
test("an archived note is left out by default and found, marked, with include_archived", async () => {
  const f = await fixture();
  f.note("old-plan.md", "needle from an old plan");
  expect(await f.search("needle")).toEqual(["memory/old-plan.md:1 2026-11-07: needle from an old plan"]);
  const result = await f.actions.edit({ file: "memory/old-plan.md", action: "archive" });
  expect(result).toMatchObject({ saved: true, op: "archive", to: "memory/archive/old-plan.md" });
  expect(await f.search("needle")).toEqual([]);
  const [hit] = await f.search("needle", 30, 8, { includeArchived: true });
  expect(hit).toMatch(/^memory\/archive\/old-plan\.md:1 \d{4}-\d{2}-\d{2} \[archived\]: needle from an old plan$/);
});

// Purpose: a line starting with - YYYY-MM-DD shows that date, and the dated hits of one file sit together, newest first (k-ftssearch-1).
test("dated lines show their date and one file's dated hits are grouped newest first", async () => {
  const f = await fixture();
  f.note("french.md", "- 2026-10-01 法语 lesson one\n- 2026-11-02 法语 lesson two\nundated 法语 note\n");
  f.note("other.md", "法语 法语 法语");
  expect(await f.search("法语")).toEqual([
    "memory/other.md:1 2026-11-07: 法语 法语 法语",
    "memory/french.md:3 2026-11-07: undated 法语 note",
    "memory/french.md:2 2026-11-07 dated 2026-11-02: - 2026-11-02 法语 lesson two",
    "memory/french.md:1 2026-11-07 dated 2026-10-01: - 2026-10-01 法语 lesson one",
  ]);
});
