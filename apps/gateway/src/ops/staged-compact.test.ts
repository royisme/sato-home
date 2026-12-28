// Purpose: staged hot-cache compaction (k-compact-stage-1) keeps a candidate summary in memory past 60% of the window without moving any row, head or loaded tool, commits it only where the window would re-anchor anyway, drops it when stale or reset, stops a generation on owner input while keeping a ready one, covers spaces and skips self, and waits for +15% growth after a skip.
import { afterEach, expect, test } from "bun:test";
import { createActiveToolStore } from "../controller/active-tools";
import { BRAIN_HISTORY_CHARS } from "../controller/context";
import { createJournal, type Conv } from "../coordinator/journal";
import { openDb } from "../db/open";
import { createStagedCompactor } from "./staged-compact";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
/** One turn of 4,000 characters: a question and its reply. */
const TURN = 2000;

type Generate = (conv: Conv, input: string, signal: AbortSignal, maxThrough: number) => Promise<{ summaryText: string; through: number } | undefined>;

const rig = async (generate?: Generate) => {
  const db = await openDb(":memory:");
  cleanup.push(() => db.close());
  const journal = createJournal(db.database, () => 1000);
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  const busy = new Set<Conv>();
  const calls: { conv: Conv; input: string; signal: AbortSignal; maxThrough: number }[] = [];
  const activeTools = createActiveToolStore();
  const staged = createStagedCompactor({
    database: db.database,
    journal,
    isBusy: (conv) => busy.has(conv),
    generateCandidate: async (conv, input, signal, maxThrough) => {
      calls.push({ conv, input, signal, maxThrough });
      return generate === undefined ? { summaryText: "the gist", through: maxThrough } : generate(conv, input, signal, maxThrough);
    },
    onCommitted: (conv) => activeTools.clear(conv),
    onStage: (stage, fields) => void stages.push({ stage, ...(fields === undefined ? {} : { fields }) }),
    settleMs: 0,
    busyChecks: 2,
  });
  /** `count` turns of 4,000 characters; returns the seq of each agent reply. */
  const turns = async (conv: Conv, count: number) => {
    const replies: number[] = [];
    for (let index = 0; index < count; index += 1) {
      const asked = await journal.add({ kind: "owner_said", conv, payload: { text: "q".repeat(TURN) } });
      replies.push(await journal.add({ kind: "agent_said", conv, payload: { reply_to: asked, full: "a".repeat(TURN), heard: "a".repeat(TURN), interrupted: false } }));
    }
    return replies;
  };
  const rows = () => db.database.all<{ seq: number }>("SELECT seq FROM ha_events ORDER BY seq");
  const summaries = (conv: Conv) => db.database.all<{ seq: number }>("SELECT seq FROM ha_events WHERE conv = ? AND kind = 'summary'", conv);
  return { db, journal, stages, busy, calls, activeTools, staged, turns, rows, summaries };
};

const stageNames = (s: Awaited<ReturnType<typeof rig>>) => s.stages.map((entry) => entry.stage);
const historySeqs = async (s: Awaited<ReturnType<typeof rig>>, conv: Conv) => (await s.journal.history(conv, BRAIN_HISTORY_CHARS)).map((event) => event.seq);

test("below 60% nothing starts; past it one candidate is kept in memory, no row is written and the window's head stays", async () => {
  const s = await rig();
  await s.turns("telegram", 5);
  await s.staged.onTurnEnd("telegram");
  expect(s.calls).toHaveLength(0);
  expect(s.staged.statusOf("telegram").status).toBe("idle");

  await s.turns("telegram", 5);
  const prefix = await historySeqs(s, "telegram");
  const before = await s.rows();
  await s.staged.onTurnEnd("telegram");
  expect(s.calls).toHaveLength(1);
  // Ten turns of two rows; the four newest turns (16,000 characters) are protected, so turn 6's reply is the newest line a summary covers.
  const maxThrough = before[11]!.seq;
  expect(s.calls[0]!.maxThrough).toBe(maxThrough);
  expect(s.calls[0]!.input).toContain(`reaches at most line #${maxThrough}`);
  expect(s.calls[0]!.input).not.toMatch(/\b(should|must|please|consider|recommend)\b/i);
  expect(await s.rows()).toEqual(before);
  expect(await s.journal.peekHistory("telegram", BRAIN_HISTORY_CHARS)).toMatchObject({ wouldReanchor: false, anchor: prefix[0] });
  expect(await historySeqs(s, "telegram")).toEqual(prefix);
  expect(s.staged.statusOf("telegram")).toMatchObject({ status: "ready", candidate: { summaryText: "the gist", through: maxThrough, maxThrough } });
  expect(stageNames(s)).toEqual(["staged_compact_started", "staged_compact_ready"]);
  // A later turn end with a ready candidate starts nothing.
  await s.staged.onTurnEnd("telegram");
  expect(s.calls).toHaveLength(1);
});

test("the candidate waits while the window holds, then commits where it would re-anchor, clears loaded tools and keeps the recent turns", async () => {
  const s = await rig();
  await s.turns("chat", 10);
  const prefix = await historySeqs(s, "chat");
  await s.staged.onTurnEnd("chat");
  const through = s.staged.statusOf("chat").candidate!.through;
  s.activeTools.remember("chat", ["web_search"]);

  await s.turns("chat", 2);
  expect(await s.staged.maybeCommitBeforeTurn("chat")).toBe(false);
  expect(s.staged.statusOf("chat").status).toBe("ready");
  expect((await historySeqs(s, "chat")).slice(0, prefix.length)).toEqual(prefix);
  expect(await s.summaries("chat")).toEqual([]);

  // 68,000 characters from the head no longer fit 64,000: this turn's window moves anyway.
  await s.turns("chat", 5);
  expect((await s.journal.peekHistory("chat", BRAIN_HISTORY_CHARS)).wouldReanchor).toBe(true);
  const recent = (await s.rows()).filter((row) => row.seq > through).map((row) => row.seq);
  expect(await s.staged.maybeCommitBeforeTurn("chat")).toBe(true);
  expect(await s.summaries("chat")).toHaveLength(1);
  expect(s.activeTools.loaded("chat")).toEqual([]);
  expect(s.staged.statusOf("chat").status).toBe("idle");
  const window = await s.journal.history("chat", BRAIN_HISTORY_CHARS);
  expect(window[0]!.kind).toBe("summary");
  expect(window.slice(1).map((event) => event.seq)).toEqual(recent);
  expect(stageNames(s).at(-1)).toBe("staged_compact_committed");
});

test("owner input stops a generation in flight at once, and keeps a ready candidate", async () => {
  const s = await rig((_conv, _input, signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve(undefined))));
  await s.turns("telegram", 10);
  const evaluation = s.staged.onTurnEnd("telegram");
  for (let tries = 0; s.calls.length === 0 && tries < 50; tries += 1) await flush();
  expect(s.staged.statusOf("telegram").status).toBe("generating");
  s.staged.cancelGeneration("telegram");
  expect(s.calls[0]!.signal.aborted).toBe(true);
  expect(s.staged.statusOf("telegram").status).toBe("idle");
  await evaluation;
  expect(s.stages.at(-1)).toEqual({ stage: "staged_compact_skipped", fields: { conv: "telegram", reason: "cancelled" } });

  const ready = await rig();
  await ready.turns("telegram", 10);
  await ready.staged.onTurnEnd("telegram");
  ready.staged.cancelGeneration("telegram");
  expect(ready.staged.statusOf("telegram").status).toBe("ready");
  // A reset drops it.
  ready.staged.clear("telegram");
  expect(ready.staged.statusOf("telegram")).toEqual({ status: "idle" });
});

test("a stale candidate (a reset, another summary, a rewritten covered reply) is discarded and nothing is written", async () => {
  for (const change of ["reset", "summary", "heard"] as const) {
    const s = await rig();
    const replies = await s.turns("telegram", 10);
    await historySeqs(s, "telegram");
    await s.staged.onTurnEnd("telegram");
    expect(s.staged.statusOf("telegram").status).toBe("ready");
    if (change === "reset") await s.journal.add({ kind: "reset", conv: "telegram", payload: {} });
    if (change === "summary") await s.journal.add({ kind: "summary", conv: "telegram", payload: { text: "other", through: replies[0]! } });
    if (change === "heard") await s.journal.heard("telegram", replies[1]! - 1, "cut short");
    await s.turns("telegram", 7);
    const before = await s.rows();
    expect(await s.staged.maybeCommitBeforeTurn("telegram")).toBe(false);
    expect(await s.rows()).toEqual(before);
    expect(s.staged.statusOf("telegram").status).toBe("idle");
    expect(String(s.stages.at(-1)!.fields!.reason)).toMatch({ reset: /^reset moved/, summary: /another summary landed/, heard: /a covered line changed/ }[change]);
  }
});

test("a space is staged like an owner conversation, self never is, and a busy conversation is skipped", async () => {
  const s = await rig();
  await s.turns("thread:french", 10);
  await s.turns("self", 10);
  await s.staged.onTurnEnd("thread:french");
  await s.staged.onTurnEnd("self");
  expect(s.calls.map((call) => call.conv)).toEqual(["thread:french"]);
  expect(s.staged.statusOf("thread:french").status).toBe("ready");

  await s.turns("page", 10);
  s.busy.add("page");
  await s.staged.onTurnEnd("page");
  expect(s.calls).toHaveLength(1);
  expect(s.staged.statusOf("page").status).toBe("idle");
});

test("after a no_change the conversation is evaluated again only once it grew by 15% of the budget", async () => {
  const s = await rig(async () => undefined);
  await s.turns("telegram", 10);
  await s.staged.onTurnEnd("telegram");
  expect(s.calls).toHaveLength(1);
  expect(s.stages.at(-1)).toEqual({ stage: "staged_compact_skipped", fields: { conv: "telegram", reason: "no_change" } });
  await s.turns("telegram", 2);
  await s.staged.onTurnEnd("telegram");
  expect(s.calls).toHaveLength(1);
  // 12,000 characters since the skip: past 15% of 64,000.
  await s.turns("telegram", 1);
  await s.staged.onTurnEnd("telegram");
  expect(s.calls).toHaveLength(2);
});
