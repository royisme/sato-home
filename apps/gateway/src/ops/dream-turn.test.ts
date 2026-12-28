// Purpose: the daily dream (k-self-1) writes one `self:dream` input row of `self` with factual lines and what was said since the last dream, and moves `ha_dream` in the same transaction.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConversationEntry } from "../agent/conversation-entries";
import { readDreamRow } from "../agent/dream-run";
import { loadPersona } from "../agent/persona";
import { createJournal, type Conv } from "../coordinator/journal";
import { openDb } from "../db/open";
import { createNotifier } from "../reach/notify";
import { isQuiet } from "../reach/quiet";
import type { Notification } from "../types";
import { hostJobsOf } from "./host-jobs";
import { dreamInput, dreamJobOf, type DreamLine } from "./dream-turn";
import { localStamp } from "./wake";

const NIGHT = new Date(2026, 10, 5, 3, 12).getTime();
const ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;
const QUIET = { start: "23:00", end: "08:00", timeZone: ZONE };
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

const rig = async () => {
  const root = mkdtempSync(join(tmpdir(), "dream-turn-"));
  const personaDir = join(root, "persona");
  mkdirSync(join(personaDir, "memory"), { recursive: true });
  writeFileSync(join(personaDir, "SOUL.md"), "quiet\n");
  writeFileSync(join(personaDir, "MEMORY.md"), "the old memory\n");
  const db = await openDb(":memory:");
  cleanup.push(async () => { await db.close(); rmSync(root, { recursive: true, force: true }); });
  const entries: ConversationEntry[] = [];
  const state = { lastInput: undefined as number | undefined, at: NIGHT - 60 * 60_000 };
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  const announced: Notification[] = [];
  const journal = createJournal(db.database, () => state.at);
  const makeJob = () => dreamJobOf({
    database: db.database,
    conversation: {
      readEntries: async (cursor) => {
        const found = entries.filter((entry) => Number(entry.id) > Number(cursor ?? 0));
        return { entries: found, cursor: found.at(-1)?.id ?? cursor ?? "" };
      },
    },
    presence: { lastOwnerInputAt: () => state.lastInput },
    notifier: createNotifier({ database: db.database, now: () => NIGHT, quiet: QUIET }),
    announce: (row) => { announced.push(row); },
    input: (now, row, exported, lines) => dreamInput(now, ZONE, personaDir, row, exported, lines, (conv) => conv),
    onStage: (stage, fields) => { stages.push({ stage, ...(fields === undefined ? {} : { fields }) }); },
  });
  const job = makeJob();
  const ended = () => stages.filter((line) => line.stage === "dream_done" || line.stage === "dream_failed").length;
  /** One tick, then wait up to `wait` ms for the detached dream it started (if any) to end. */
  const tick = async (now = NIGHT, run = job, wait = 2000) => {
    const before = ended();
    await run.run(now);
    for (let waited = 0; waited < wait && ended() === before; waited += 5) await Bun.sleep(5);
  };
  const said = (conv: Conv, kind: "owner_said" | "agent_said", text: string) =>
    journal.add({ kind, conv, payload: kind === "owner_said" ? { text } : { full: text } });
  const rows = () => db.database.all<{ task: string; kind: string; conv: string; payload: string }>("SELECT task, kind, conv, payload FROM ha_notifications");
  const journalSeq = async () => (await db.database.get<{ journal_seq: number | null }>("SELECT journal_seq FROM ha_dream WHERE id = 1"))?.journal_seq;
  return { personaDir, db, state, entries, stages, announced, said, rows, journalSeq, makeJob, job, tick };
};

test("the dream job writes one self:dream row after 03:00 when the owner is away, inside quiet hours too, once a day", async () => {
  const s = await rig();
  s.entries.push({ id: "1", role: "user", text: "A conversation entry." });
  await s.job.run(new Date(2026, 10, 5, 2, 59).getTime());
  s.state.lastInput = NIGHT - 9 * 60_000;
  await s.job.run(NIGHT);
  expect(await s.rows()).toEqual([]);
  s.state.lastInput = NIGHT - 10 * 60_000;
  expect(isQuiet(NIGHT, QUIET)).toBe(true);
  const jobs = hostJobsOf({ dream: s.job, controller: {}, requestGone: () => {} });
  expect(jobs.map((job) => job.name)).toEqual(["dream"]);
  await s.tick(NIGHT, jobs[0]!);
  expect((await s.rows()).map((row) => [row.task, row.kind, row.conv])).toEqual([["self:dream", "self_input", "self"]]);
  expect(s.announced.map((row) => [row.taskId, row.via])).toEqual([["self:dream", "dream"]]);
  expect(s.announced[0]!.text).toStartWith("[dream]");
  expect(await readDreamRow(s.db.database)).toEqual({ cursor: "1", lastRunAt: NIGHT, lastStatus: "applied", lastDoneDay: "2026-11-05" });
  // A day already dreamed starts no dream, so no stage comes: wait 200 ms, not 2 s.
  await s.tick(NIGHT + 60_000, s.job, 200);
  await s.tick(NIGHT + 120_000, s.makeJob(), 200);
  expect(await s.rows()).toHaveLength(1);
  expect(s.stages.filter((line) => line.stage === "dream_done")).toHaveLength(1);
}, 15000);

test("nothing new on the page, the board or the journal gives no_new_entries and no row", async () => {
  const s = await rig();
  await s.said("telegram", "owner_said", "already dreamed");
  await s.db.database.run("INSERT INTO ha_dream (id, cursor, journal_seq) VALUES (1, '1', 1)");
  // A row of `self` is the dream's own conversation, never its input.
  await s.said("self", "agent_said", "my own reply");
  await s.tick();
  expect(await s.rows()).toEqual([]);
  expect(s.announced).toEqual([]);
  expect(await readDreamRow(s.db.database)).toEqual({ cursor: "1", lastStatus: "no_new_entries", lastDoneDay: "2026-11-05" });
});

test("journal rows after journal_seq give one row whose text holds their lines, and journal_seq moves with it", async () => {
  const s = await rig();
  await s.said("telegram", "owner_said", "before the last dream");
  await s.db.database.run("INSERT INTO ha_dream (id, journal_seq) VALUES (1, 1)");
  s.state.at = new Date(2026, 10, 4, 21, 5).getTime();
  await s.said("telegram", "owner_said", "帮我查一下天气");
  await s.said("telegram", "agent_said", "明天晴。");
  await s.said("self", "agent_said", "not a line of the owner's conversations");
  const last = await s.said("device", "owner_said", "x".repeat(400));
  await s.tick();
  const text = s.announced[0]!.text;
  const stamp = localStamp(s.state.at, ZONE).slice(-11);
  expect(text.split("\n").slice(-4)).toEqual([
    "Since the last dream, in the journal (3 lines, oldest first):",
    `telegram owner ${stamp}: 帮我查一下天气`,
    `telegram you ${stamp}: 明天晴。`,
    `device owner ${stamp}: ${"x".repeat(300)}`,
  ]);
  expect(text).not.toContain("before the last dream");
  expect(text).not.toContain("Since the last dream, on the page and the board");
  expect(await s.journalSeq()).toBe(last);
  expect((await readDreamRow(s.db.database)).lastStatus).toBe("applied");
});

test("a thread's line reaches the dream's journal block as `thread:<name>` and a `self` line never does; a thread line alone still writes the row", async () => {
  const s = await rig();
  await s.said("telegram", "owner_said", "before the last dream");
  await s.db.database.run("INSERT INTO ha_dream (id, journal_seq) VALUES (1, 1)");
  s.state.at = new Date(2026, 10, 4, 21, 5).getTime();
  await s.said("thread:french", "owner_said", "bonjour, c'est moi");
  await s.said("self", "agent_said", "my own reply");
  await s.tick();
  const stamp = localStamp(s.state.at, ZONE).slice(-11);
  expect(s.announced[0]!.text.split("\n").slice(-2)).toEqual([
    "Since the last dream, in the journal (1 lines, oldest first):",
    `thread:french owner ${stamp}: bonjour, c'est moi`,
  ]);
  expect(s.announced[0]!.text).not.toContain("my own reply");

  // With only a thread line since the last dream the job writes its row, not `no_new_entries`.
  const t = await rig();
  await t.said("telegram", "owner_said", "before the last dream");
  await t.db.database.run("INSERT INTO ha_dream (id, journal_seq) VALUES (1, 1)");
  t.state.at = new Date(2026, 10, 4, 21, 6).getTime();
  const last = await t.said("thread:french", "owner_said", "encore un mot");
  await t.tick();
  expect((await t.rows()).map((row) => [row.task, row.kind, row.conv])).toEqual([["self:dream", "self_input", "self"]]);
  expect(await t.journalSeq()).toBe(last);
  expect(await readDreamRow(t.db.database)).toEqual({ cursor: "", lastRunAt: NIGHT, lastStatus: "applied", lastDoneDay: "2026-11-05" });
});

test("a chat line alone reaches the dream and advances its journal cursor", async () => {
  const s = await rig();
  const last = await s.said("chat", "owner_said", "the main text conversation");
  await s.tick();

  expect(s.announced).toHaveLength(1);
  expect(s.announced[0]?.text).toContain(`chat owner ${localStamp(s.state.at, ZONE).slice(-11)}: the main text conversation`);
  expect(await s.journalSeq()).toBe(last);
});

test("the row and ha_dream are written both or neither", async () => {
  const s = await rig();
  await s.said("telegram", "owner_said", "something new");
  await s.db.database.run("CREATE TRIGGER reject_dream BEFORE INSERT ON ha_dream BEGIN SELECT RAISE(ABORT, 'fixture dream failure'); END");
  await s.tick();
  expect(s.stages.some((line) => line.stage === "dream_failed")).toBe(true);
  expect(await s.rows()).toEqual([]);
  expect(s.announced).toEqual([]);
  expect(await s.journalSeq()).toBeUndefined();
});

test("the input states the sizes against the caps and the note files, then the page and board block", async () => {
  const s = await rig();
  const memory = join(s.personaDir, "memory");
  for (const [name, text, age] of [["2026-11-03.md", "old", 1], ["2026-11-04.md", "first\nsecond\n", 2], ["topic.md", "topic", 3]] as const) {
    writeFileSync(join(memory, name), text);
    utimesSync(join(memory, name), NIGHT + age, NIGHT + age);
  }
  const input = dreamInput(NIGHT, ZONE, s.personaDir, { lastDoneDay: "2026-11-04" },
    [{ id: "1", role: "user", text: "A conversation entry." }, { id: "2", role: "assistant", text: "reply" }], [], (conv) => conv);
  const lines = input.split("\n");
  expect(lines[0]).toBe("[dream] Now Thursday 2026-11-05 03:12. The host starts this turn once a day while the owner is away.");
  expect(lines[1]).toBe("The last dream's day was 2026-11-04.");
  expect(input).not.toContain("dreams/");
  expect(input).not.toContain("Since then:");
  expect(input).toContain("Daily note memory/2026-11-04.md: 2 lines.");
  expect(input).not.toContain("Daily note memory/2026-11-03.md");
  for (const [name, chars, cap] of [["SOUL.md", 6, 3000], ["IDENTITY.md", 0, 1000], ["USER.md", 0, 3000], ["OPEN.md", 0, 2048], ["MEMORY.md", 15, 4096]]) {
    expect(input).toContain(`${name}: ${chars} characters; cap ${cap}.`);
  }
  expect(input).toContain(`Loaded core total: ${loadPersona(s.personaDir).length} characters; cap 12000.`);
  expect(input.indexOf("memory/topic.md:")).toBeLessThan(input.indexOf("memory/2026-11-04.md: 13 characters"));
  expect(lines.slice(-3)).toEqual([
    "Since the last dream, on the page and the board (2 lines, oldest first):",
    "owner: A conversation entry.",
    "you: reply",
  ]);
  for (let n = 0; n < 55; n++) writeFileSync(join(memory, `file-${n}.md`), "x");
  const capped = dreamInput(NIGHT, ZONE, s.personaDir, {}, [], [], (conv) => conv);
  expect(capped.match(/^memory\//gm)).toHaveLength(50);
  expect(capped).toContain("There was no previous dream.");
  expect(capped).not.toContain("Since the last dream");
});

test("the [overlap] block sits right after [friction] and before the line blocks, and is left out when empty", () => {
  const dir = mkdtempSync(join(tmpdir(), "dream-overlap-"));
  cleanup.push(async () => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "memory"));
  const entries: ConversationEntry[] = [{ id: "1", role: "user", text: "hello" }];
  const input = dreamInput(NIGHT, ZONE, dir, {}, entries, [], (conv) => conv, "[library] lib", "[friction] fr", "[overlap] ov");
  const lines = input.split("\n");
  const at = lines.indexOf("[overlap] ov");
  expect(lines[at - 1]).toBe("[friction] fr");
  expect(lines[at + 1]).toStartWith("Since the last dream, on the page and the board");
  expect(dreamInput(NIGHT, ZONE, dir, {}, entries, [], (conv) => conv, "", "", "")).not.toContain("[overlap]");
});

test("a block over its budget keeps its newest lines and names the lines left out", () => {
  const dir = mkdtempSync(join(tmpdir(), "dream-block-"));
  cleanup.push(async () => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "memory"));
  // Each line is this prefix and 300 characters of text, plus its new line.
  const prefix = `telegram owner ${localStamp(NIGHT, ZONE).slice(-11)}: `;
  const journal: DreamLine[] = Array.from({ length: 40 }, (_, n) => ({
    seq: n + 1, at: NIGHT, conv: "telegram", kind: "owner_said", text: `${String(n).padStart(2, "0")}${"y".repeat(400)}`,
  }));
  const lines = dreamInput(NIGHT, ZONE, dir, {}, [], journal, (conv) => conv).split("\n");
  const header = lines.findIndex((line) => line.startsWith("Since the last dream, in the journal"));
  const kept = lines.slice(header + 1);
  expect(kept.length).toBe(Math.floor(10000 / (prefix.length + 300 + 1)));
  expect(lines[header]).toBe(`Since the last dream, in the journal (${kept.length} lines, oldest first; ${40 - kept.length} older lines left out):`);
  expect(kept.at(-1)).toStartWith(`${prefix}39y`);
  expect(kept.every((line) => line.length === prefix.length + 300)).toBe(true);
});
