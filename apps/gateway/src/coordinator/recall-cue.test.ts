// Purpose: out-of-window recall cues (k-recall-cue-1) take rare terms mechanically, search only this conversation's lines between its reset and the visible window, re-read and scrub each candidate, and never call a model.
import { afterEach, expect, test } from "bun:test";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { refreshIndex } from "../agent/search-index";
import { openDb } from "../db/open";
import { createJournal, type Conv, type JournalEvent } from "./journal";
import { extractRareTerms, findRecallCue, MAX_TERMS } from "./recall-cue";

const AT = Date.parse("2026-12-01T12:00:00Z");
const fixtures: { root: string; db: Awaited<ReturnType<typeof openDb>> }[] = [];
afterEach(async () => {
  for (const { root, db } of fixtures.splice(0)) {
    await db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

async function fixture(envValues: string[] = []) {
  const root = mkdtempSync(join(tmpdir(), "homeagent-recall-cue-"));
  const db = await openDb(":memory:");
  fixtures.push({ root, db });
  await SqliteStorage.open(db.database);
  mkdirSync(join(root, "home", "memory"), { recursive: true });
  const journal = createJournal(db.database, () => AT);
  const stages: [string, Record<string, unknown> | undefined][] = [];
  const say = (conv: Conv, text: string, kind: "owner_said" | "agent_said" = "owner_said", extra: Record<string, unknown> = {}) =>
    journal.add({ kind, conv, payload: kind === "agent_said" ? { full: text, ...extra } : { text, ...extra } });
  const rows = async (conv: Conv, from: number): Promise<JournalEvent[]> =>
    (await db.database.all<JournalEvent & { payload: string }>("SELECT * FROM ha_events WHERE conv = ? AND seq >= ? ORDER BY seq", conv, from))
      .map((row) => ({ ...row, payload: JSON.parse(row.payload) as Record<string, unknown> }));
  const cue = (conv: Conv, triggerText: string, triggerSeq: number, visibleHistory: JournalEvent[], visibleText = "") =>
    findRecallCue({ database: db.database, timeZone: "UTC", envValues: () => envValues, onStage: (stage, fields) => stages.push([stage, fields]) },
      { conv, triggerText, triggerSeq, visibleHistory, visibleText });
  return { journal, say, rows, cue, stages, database: db.database, refresh: () => refreshIndex(db.database, root, join(root, "home")) };
}

test("extractRareTerms keeps paths, identifiers, backticked spans and Han phrases, and skips stop words, numbers, dates and secrets", () => {
  // Purpose: the term rule is mechanical and conservative, and a secret never becomes a term (K12).
  expect(extractRareTerms("look at apps/gateway/src/agent/search-index.ts please")).toEqual(["apps/gateway/src/agent/search-index.ts"]);
  expect(extractRareTerms("did createTurnClearer and BRAIN_HISTORY_CHARS land in k-cachewindow-1?")).toEqual(["createTurnClearer", "BRAIN_HISTORY_CHARS", "k-cachewindow-1"]);
  expect(extractRareTerms("run `launchctl kickstart` again")).toEqual(["launchctl kickstart"]);
  expect(extractRareTerms("能不能帮我看看法语口语考试")).toEqual(["法语口语考试"]);
  expect(extractRareTerms("the and with this 2026-12-01 12:30 42 hello world")).toEqual([]);
  expect(extractRareTerms("see https://example.org/a/b/c.html?token_id=abcdef")).toEqual([]);
  expect(extractRareTerms("my key is sk-abcdefgh12345678xyz")).toEqual([]);
  expect(extractRareTerms("the value zebraQuokka99 again", ["zebraQuokka99"])).toEqual([]);
  expect(extractRareTerms("aaaBbb cccDdd eeeFff gggHhh iiiJjj")).toHaveLength(MAX_TERMS);
});

test("an out-of-window line is found when the summary row is newer than the visible lines", async () => {
  // Purpose: the window's lower edge is the oldest visible verbatim row, never history[0], which may be a newer summary.
  const f = await fixture();
  const old = await f.say("telegram", "we renamed it to createTurnClearer yesterday");
  await f.say("telegram", "ok");
  const first = await f.say("telegram", "visible one");
  const inWindow = await f.say("telegram", "inside mentions wireRecallThing here", "agent_said");
  const summary = await f.journal.add({ kind: "summary", conv: "telegram", payload: { text: "short", through: old + 1 } });
  const trigger = await f.say("telegram", "what about createTurnClearer and wireRecallThing?");
  await f.refresh();
  const visible = [...await f.rows("telegram", summary), ...await f.rows("telegram", first)].filter((row) => row.seq < trigger && row.kind !== "summary" || row.seq === summary);
  const line = await f.cue("telegram", "what about createTurnClearer and wireRecallThing?", trigger, visible);
  expect(line).toBe(`[recall] Earlier lines in this conversation outside the current window mention "createTurnClearer": #${old} (2026-12-01). Use conversation_read to inspect verbatim.`);
  // A term found only inside the window is no cue, even when the turn's text leaves it out.
  expect(await f.cue("telegram", "and wireRecallThing?", trigger, visible)).toBeUndefined();
  expect(inWindow).toBeGreaterThan(first);
  expect(f.stages.every(([stage, fields]) => stage === "recall_cue" && !JSON.stringify(fields).includes("createTurnClearer"))).toBe(true);
});

test("no cue crosses a reset, another space or a widget row, or repeats what the turn shows", async () => {
  // Purpose: the search stays inside this conversation since its last reset, and a visible term is no noise.
  const f = await fixture();
  await f.say("telegram", "before reset: oldResetTerm mentioned");
  await f.journal.add({ kind: "reset", conv: "telegram", payload: {} });
  await f.say("thread:id:1", "the thread says threadOnlyTerm");
  await f.journal.add({ kind: "widget", conv: "telegram", payload: { text: "widgetOnlyTerm chart", widget: {} } });
  const kept = await f.say("telegram", "after reset shownAlready noted");
  await f.say("telegram", "filler");
  const first = await f.say("telegram", "visible line");
  const trigger = await f.say("telegram", "x");
  await f.refresh();
  const visible = await f.rows("telegram", first);
  for (const text of ["oldResetTerm?", "threadOnlyTerm?", "widgetOnlyTerm?"]) expect(await f.cue("telegram", text, trigger, visible)).toBeUndefined();
  expect(await f.cue("telegram", "shownAlready?", trigger, visible, "a note says shownAlready")).toBeUndefined();
  expect(await f.cue("telegram", "shownAlready?", trigger, visible)).toContain(`#${kept} `);
  // No visible verbatim row: no lower edge, no work.
  expect(await f.cue("telegram", "shownAlready?", trigger, [])).toBeUndefined();
});

test("a voice reply cut by journal.heard before the term drops the stale index hit", async () => {
  // Purpose: candidates are re-read from ha_events, so the heard text decides, not the indexed full text.
  const f = await fixture();
  const asked = await f.say("device", "tell me");
  await f.say("device", "first part then cutAwayTerm at the end", "agent_said", { reply_to: asked });
  await f.say("device", "filler");
  const first = await f.say("device", "visible");
  const trigger = await f.say("device", "cutAwayTerm?");
  await f.refresh();
  const visible = await f.rows("device", first);
  expect(await f.cue("device", "cutAwayTerm?", trigger, visible.filter((row) => row.seq < trigger))).toContain("cutAwayTerm");
  await f.journal.heard("device", asked, "first part");
  expect(await f.cue("device", "cutAwayTerm?", trigger, visible.filter((row) => row.seq < trigger))).toBeUndefined();
});

test("secrets are scrubbed from the words and from each candidate row", async () => {
  // Purpose: a secret is never a search term, and a match that exists only inside a secret is no match (K12).
  const f = await fixture(["zebraQuokka99"]);
  await f.say("telegram", "the env value zebraQuokka99 was pasted");
  await f.say("telegram", "key sk-createTurnClearer12345 leaked"); // secret-scan: allow
  await f.say("telegram", "filler");
  const first = await f.say("telegram", "visible");
  const trigger = await f.say("telegram", "x");
  await f.refresh();
  const visible = await f.rows("telegram", first);
  expect(await f.cue("telegram", "zebraQuokka99?", trigger, visible.filter((row) => row.seq < trigger))).toBeUndefined();
  expect(await f.cue("telegram", "createTurnClearer?", trigger, visible.filter((row) => row.seq < trigger))).toBeUndefined();
});

test("a missing index is no cue and never throws", async () => {
  // Purpose: a failed lookup leaves the foreground turn untouched (E3) and its stage line holds no query text.
  const f = await fixture();
  await f.say("telegram", "old missingIndexTerm");
  const first = await f.say("telegram", "visible");
  const trigger = await f.say("telegram", "x");
  await f.database.run("DROP TABLE ha_search");
  expect(await f.cue("telegram", "missingIndexTerm?", trigger, (await f.rows("telegram", first)).filter((row) => row.seq < trigger))).toBeUndefined();
  expect(f.stages.at(-1)?.[1]).toMatchObject({ failed: true, hits: 0 });
  expect(JSON.stringify(f.stages)).not.toContain("missingIndexTerm");
});
