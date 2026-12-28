// Purpose: the FTS5 search index (k-ftssearch-1) follows files by stat and SQLite sources by cursor, and matches Chinese words, with no model.
import { afterEach, expect, test } from "bun:test";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openDb } from "../db/open";
import { MAX_FILE_BYTES, refreshIndex, reindexFile, searchIndex } from "./search-index";
import { tokenize } from "./text-search";

const fixtures: { root: string; db: Awaited<ReturnType<typeof openDb>> }[] = [];
afterEach(async () => {
  for (const { root, db } of fixtures.splice(0)) {
    await db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "homeagent-search-index-"));
  const db = await openDb(":memory:");
  fixtures.push({ root, db });
  await SqliteStorage.open(db.database);
  const personaDir = join(root, "home");
  mkdirSync(join(personaDir, "memory"), { recursive: true });
  let tick = Date.parse("2026-12-01T12:00:00Z");
  return {
    root, personaDir, database: db.database,
    write: (rel: string, text: string) => {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), text);
      tick += 1000;
      utimesSync(join(root, rel), new Date(tick), new Date(tick));
    },
    refresh: () => refreshIndex(db.database, root, personaDir),
    search: async (query: string, scopes?: string[], includeArchived = false) =>
      (await searchIndex(db.database, { terms: tokenize(query), scopes, includeArchived, since: 0, limit: 20 })).map((hit) => hit.text),
    paths: async () => (await db.database.all<{ path: string }>("SELECT DISTINCT path FROM ha_search_doc WHERE path IS NOT NULL ORDER BY path")).map((row) => row.path),
    event: (kind: string, conv: string, payload: Record<string, unknown>) =>
      db.database.run("INSERT INTO ha_events (at, kind, conv, task, payload) VALUES (?, ?, ?, NULL, ?)", tick, kind, conv, JSON.stringify(payload)),
  };
}

// Purpose: a 2-character Chinese word and a mixed Chinese and English query match, which the trigram tokenizer cannot do.
test("a 2-character Chinese word and a mixed Chinese and English query match through the pre-tokenized index", async () => {
  const f = await fixture();
  f.write("home/memory/french.md", "我的法语课在周二\nLaunchctl 门禁 needs a reload\nunrelated line\n");
  await f.refresh();
  expect(await f.search("法语")).toEqual(["我的法语课在周二"]);
  expect(await f.search("Launchctl 门禁")).toEqual(["Launchctl 门禁 needs a reload"]);
  expect(await f.search("launchctl")).toEqual(["Launchctl 门禁 needs a reload"]);
  expect(await f.search("missing")).toEqual([]);
});

// Purpose: only the named sources are indexed; links, dot entries, INDEX.md, the skill archive, big files and unattached folders are not.
test("the index takes only the named files and skips links, dot entries, big files and unattached workspace folders", async () => {
  const f = await fixture();
  await f.database.run("INSERT INTO ha_threads (id, name, created_at) VALUES (1, 'french', 0)");
  f.write("home/threads/french.md", "folder: tcf\nneedle thread text");
  f.write("home/threads/nobody.md", "needle thread with no row");
  f.write("home/memory/topic.md", "needle topic");
  f.write("home/memory/INDEX.md", "needle index");
  f.write("home/memory/archive/old.md", "needle archived");
  f.write("home/memory/.hidden.md", "needle hidden");
  f.write("home/SOUL.md", "needle soul");
  symlinkSync(join(f.root, "home/SOUL.md"), join(f.root, "home/memory/link.md"));
  f.write("skill-lib/skills/cook/SKILL.md", "needle skill");
  f.write("skill-lib/skills/cook/notes.md", "needle skill side file");
  f.write("skill-lib/tool-notes/git.md", "needle tool note");
  f.write("skill-lib/archive/old/SKILL.md", "needle archived skill");
  f.write("workspace/notes/deep/a.md", "needle workspace note");
  f.write("workspace/tools/run.sh", "#!/bin/sh\n# needle tool header\necho needle code\n");
  f.write("workspace/tcf/plan.md", "needle bound folder");
  f.write("workspace/tcf/node_modules/x.md", "needle module");
  f.write("workspace/loose/plan.md", "needle unattached folder");
  f.write("workspace/notes/big.md", `needle ${"x".repeat(MAX_FILE_BYTES)}`);
  await f.refresh();
  expect(await f.paths()).toEqual([
    "home/memory/archive/old.md",
    "home/memory/topic.md",
    "home/threads/french.md",
    "skill-lib/skills/cook/SKILL.md",
    "skill-lib/tool-notes/git.md",
    "workspace/notes/deep/a.md",
    "workspace/tcf/plan.md",
    "workspace/tools/run.sh",
  ]);
  expect((await f.search("needle", ["thread:id:1"])).sort()).toEqual(["needle bound folder", "needle thread text"]);
  expect((await f.search("needle", ["shared"])).sort()).toEqual(["# needle tool header", "needle skill", "needle tool note", "needle topic", "needle workspace note"]);
  expect(await f.search("archived", undefined, true)).toEqual(["needle archived"]);
  expect(await f.search("archived")).toEqual([]);
});

// Purpose: a changed file is read again by its stat, an unchanged one is not, and a removed one leaves the index.
test("a refresh rereads changed files, skips unchanged ones and drops removed ones", async () => {
  const f = await fixture();
  f.write("home/memory/a.md", "alpha first");
  f.write("home/memory/b.md", "beta");
  expect(await f.refresh()).toMatchObject({ files: 2 });
  expect(await f.refresh()).toEqual({ files: 0, rows: 0 });
  f.write("home/memory/a.md", "alpha second");
  unlinkSync(join(f.root, "home/memory/b.md"));
  expect(await f.refresh()).toEqual({ files: 2, rows: 1 });
  expect(await f.search("alpha")).toEqual(["alpha second"]);
  expect(await f.search("beta")).toEqual([]);
});

// Purpose: journal lines, summaries, task objectives and results and old turns enter by cursor, each once, host inputs left out.
test("SQLite sources enter by cursor once each, with scopes, and host-made inputs are left out", async () => {
  const f = await fixture();
  await f.event("owner_said", "telegram", { text: "needle from the owner" });
  await f.event("owner_said", "telegram", { text: "[wake] needle host input" });
  await f.event("agent_said", "self", { full: "needle of my own" });
  await f.event("summary", "thread:id:3", { text: "needle summary", through: 1 });
  await f.event("wake", "telegram", { text: "needle wake row" });
  await f.database.run(
    `INSERT INTO ha_tasks (id, project, request_key, objective, constraints, acceptance, state, revision, created_at)
     VALUES ('t-1', 'demo', 'rk-1', 'needle objective', '[]', '[]', 'completed', 1, 1)`,
  );
  await f.database.run("INSERT INTO ha_task_events (task, seq, kind, payload, created_at) VALUES ('t-1', 1, 'result', ?, 2)", JSON.stringify({ type: "result", ok: true, text: "needle result" }));
  await f.database.run(
    "INSERT INTO entries (id, conversation_id, head, commit_seq, record) VALUES (1, 1, NULL, 1, ?)",
    JSON.stringify({ id: 1, conversationId: 1, kind: "pi.user", model: [{ role: "user", content: "needle old turn", timestamp: 5 }] }),
  );
  await f.refresh();
  expect((await f.search("needle", ["owner"])).sort()).toEqual(["needle from the owner", "needle objective", "needle old turn", "needle result"]);
  expect(await f.search("needle", ["self"])).toEqual(["needle of my own"]);
  expect(await f.search("needle", ["thread:id:3"])).toEqual(["needle summary"]);
  await f.refresh();
  expect(await f.database.get("SELECT COUNT(*) AS n FROM ha_search_doc")).toEqual({ n: 6 });
  await f.event("owner_said", "page", { text: "needle later" });
  await f.refresh();
  expect(await f.search("later")).toEqual(["needle later"]);
  expect(await f.database.get("SELECT value FROM ha_search_cursor WHERE name = 'events'")).toEqual({ value: 6 });
});

// Purpose: reindexFile takes a written file at once, with no refresh, and drops a removed one; an untracked path changes nothing.
test("reindexFile indexes a written file at once and drops a removed one", async () => {
  const f = await fixture();
  f.write("home/memory/now.md", "- 2026-12-20 needle dated\nneedle plain");
  await reindexFile(f.database, f.root, join(f.root, "home/memory/now.md"), undefined, f.personaDir);
  expect(await f.database.all("SELECT line, event_date FROM ha_search_doc ORDER BY line")).toEqual([
    { line: 1, event_date: "2026-12-20" },
    { line: 2, event_date: null },
  ]);
  f.write("workspace/loose/x.md", "needle loose");
  await reindexFile(f.database, f.root, join(f.root, "workspace/loose/x.md"), undefined, f.personaDir);
  unlinkSync(join(f.root, "home/memory/now.md"));
  await reindexFile(f.database, f.root, join(f.root, "home/memory/now.md"), undefined, f.personaDir);
  expect(await f.database.get("SELECT COUNT(*) AS n FROM ha_search_doc")).toEqual({ n: 0 });
  expect(await f.database.get("SELECT COUNT(*) AS n FROM ha_search_file")).toEqual({ n: 0 });
});

// Purpose: a broken database is one stage line from reindexFile, never a throw into the write that called it (E3).
test("reindexFile never throws: a database failure is one stage line", async () => {
  const f = await fixture();
  f.write("home/memory/a.md", "alpha");
  const stages: string[] = [];
  await f.database.run("DROP TABLE ha_search_file");
  await reindexFile(f.database, f.root, join(f.root, "home/memory/a.md"), (stage) => { stages.push(stage); }, f.personaDir);
  expect(stages).toEqual(["search_index_failed"]);
});

// Purpose: brain-turn traces under turns/ (k-turntrace-1) are indexed as one readable line per call, scoped by their conversation directory.
test("turns/<safeConv>/<seq>.jsonl is indexed per tool call with the scope of its conversation; other names are not", async () => {
  const f = await fixture();
  const line = (tool: string, args: string, result: string) => JSON.stringify({ round: 1, callId: "c", tool, args, result, resultChars: result.length, isError: false, durationMs: 1 });
  f.write("home/turns/telegram/7.jsonl", `${line("bash", JSON.stringify({ cmd: "launchctl kickstart" }), "needle restarted")}\nnot json\n`);
  f.write("home/turns/self/8.jsonl", line("web_search", "{}", "needle of self"));
  f.write("home/turns/thread_id_2/9.jsonl", line("bash", "{}", "needle thread"));
  f.write("home/turns/unknown/1.jsonl", line("bash", "{}", "needle unknown"));
  f.write("home/turns/telegram/deep/1.jsonl", line("bash", "{}", "needle deep"));
  f.write("home/turns/telegram/x.md", "needle md");
  await f.refresh();
  expect(await f.paths()).toEqual(["home/turns/self/8.jsonl", "home/turns/telegram/7.jsonl", "home/turns/thread_id_2/9.jsonl"]);
  expect(await f.search("launchctl", ["owner"])).toEqual(['[bash] {"cmd":"launchctl kickstart"} -> needle restarted']);
  expect(await f.search("needle", ["self"])).toEqual(["[web_search] {} -> needle of self"]);
  expect(await f.search("needle", ["thread:id:2"])).toEqual(["[bash] {} -> needle thread"]);
  f.write("home/turns/self/10.jsonl", line("bash", "{}", "fresh trace"));
  await reindexFile(f.database, f.root, join(f.root, "home/turns/self/10.jsonl"), undefined, f.personaDir);
  expect(await f.search("fresh", ["self"])).toEqual(["[bash] {} -> fresh trace"]);
});
