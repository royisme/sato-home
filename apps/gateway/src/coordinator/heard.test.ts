// Proves the state of a brain reply that is written but not heard: which text every reader takes as said, how a row is settled after its sends, the exact `[unheard]` lines, and that they count in the history window only with two minds (k-cutwork-1).
import { expect, test } from "bun:test";
import { openDb } from "../db/open";
import { createBrainJudge } from "./brain-judge";
import { SAID_SQL, settleHeard, twoMinds, unheardLine, unspokenYet } from "./heard";
import { createJournal, saidText, type JournalEvent } from "./journal";

const AT = "2026-12-29 21:02";
const ANSWER = "明天有雨，记得带伞。";

test("the lines state what was not heard for each mind, and no other row has one", () => {
  const line = (payload: Record<string, unknown>, mind: "brain" | "mouth" = "brain") => unheardLine({ kind: "agent_said", payload: { full: ANSWER, mind: "brain", ...payload } }, mind, AT);
  const waiting = { heard: "", unspoken: true, interrupted: false };
  const cut = { heard: "明天有雨", interrupted: true };
  expect(line(waiting)).toBe(`[unheard] You wrote this for the owner at 2026-12-29 21:02, and he has not heard it: «${ANSWER}»`);
  expect(line(waiting, "mouth")).toBe(`[unheard] Your brain wrote this for the owner at 2026-12-29 21:02, and he has not heard it: «${ANSWER}»`);
  expect(line(cut)).toBe(`[unheard] You were interrupted here: of this answer, which you wrote at 2026-12-29 21:02, the owner has heard only the words above. The whole answer: «${ANSWER}»`);
  expect(line(cut, "mouth")).toBe(`[unheard] You were interrupted here: of this answer, which your brain wrote at 2026-12-29 21:02, the owner has heard only the words above. The whole answer: «${ANSWER}»`);
  expect(line({ heard: "", interrupted: true })).toStartWith("[unheard] You wrote this for the owner");
  // Heard whole, the mouth's own words, and a reply nobody was meant to hear.
  expect(line({ heard: ANSWER, interrupted: false })).toBeUndefined();
  expect(line({ heard: ANSWER, interrupted: true })).toBeUndefined();
  expect(line({ ...cut, mind: "mouth" })).toBeUndefined();
  expect(line({ full: "[SILENT]", heard: "", interrupted: true })).toBeUndefined();
});

test("two minds are the voice conversations with the mouth on, and a silent reply is never written as unspoken", () => {
  expect((["device", "page", "telegram", "chat", "self"] as const).map((conv) => twoMinds(conv, false))).toEqual([true, true, false, false, false]);
  expect(twoMinds("device", true)).toBe(false);
  expect(twoMinds("device", undefined)).toBe(true);
  expect(unspokenYet(ANSWER)).toEqual({ heard: "", unspoken: true });
  expect(unspokenYet("[SILENT]")).toEqual({});
});

test("a row is settled as heard whole, in part or not at all, once, and only the unspoken row of its wake", async () => {
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database);
    const add = (reply_to: number, over: Record<string, unknown> = {}) => journal.add({ kind: "agent_said", conv: "device", payload: { reply_to, full: ANSWER, heard: "", unspoken: true, interrupted: false, mind: "brain", ...over } });
    const seqs = [await add(0), await add(0, { reply_to: 1 })];
    const payload = async (seq: number) => (await journal.history("device", 10_000)).find((event) => event.seq === seq)!.payload;
    expect(await settleHeard(db.database, "device", 0, "明天 有雨")).toBe(true);
    expect(await payload(seqs[0]!)).toEqual({ reply_to: 0, full: ANSWER, heard: "明天 有雨", interrupted: true, mind: "brain" });
    expect(await payload(seqs[1]!)).toMatchObject({ unspoken: true });
    expect(await settleHeard(db.database, "device", 0, ANSWER)).toBe(false);
    // White space the sender added or dropped does not make a whole reply a cut one.
    expect(await settleHeard(db.database, "device", 1, ` ${ANSWER} `)).toBe(true);
    expect(await payload(seqs[1]!)).toEqual({ reply_to: 1, full: ANSWER, heard: ANSWER, interrupted: false, mind: "brain" });
    // A stopped turn's text is not all it had to say.
    const stopped = await add(seqs[1]!, { interrupted: true });
    expect(await settleHeard(db.database, "device", seqs[1]!, ANSWER)).toBe(true);
    expect(await payload(stopped)).toMatchObject({ heard: ANSWER, interrupted: true });
    const none = await add(stopped);
    expect(await settleHeard(db.database, "device", stopped, "")).toBe(true);
    expect(await payload(none)).toMatchObject({ heard: "", interrupted: true });
  } finally {
    await db.close();
  }
});

test("an unspoken answer is said nowhere: the SQL reads each row as saidText does, and the judge's lines, [others] and lines leave it out", async () => {
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database);
    const rows: Pick<JournalEvent, "kind" | "payload">[] = [
      { kind: "owner_said", payload: { text: "天气怎么样" } },
      { kind: "agent_said", payload: { reply_to: 1, full: "我查一下。", heard: "我查一下。", interrupted: false, mind: "mouth" } },
      { kind: "agent_said", payload: { reply_to: 1, full: "很长的一段", heard: "很长", interrupted: true, mind: "brain" } },
      { kind: "agent_said", payload: { reply_to: 1, full: ANSWER, heard: "", interrupted: false, unspoken: true, mind: "brain" } },
      { kind: "agent_said", payload: { reply_to: 1, full: "没有 heard 的旧行", interrupted: true } },
      { kind: "command", payload: { fact: "a fact" } },
      { kind: "wake", payload: {} },
    ];
    for (const row of rows) await journal.add({ ...row, conv: "device" });
    const sql = await db.database.all<{ said: string }>(`SELECT ${SAID_SQL} AS said FROM ha_events ORDER BY seq`);
    expect(sql.map((row) => row.said)).toEqual(rows.map((row) => saidText(row as JournalEvent)));
    expect(sql[3]!.said).toBe("");
    const asked: string[][] = [];
    const decide = createBrainJudge({ database: db.database, model: () => "typesafe/jev-1.14", onStage: () => {}, ask: async (input) => {
      asked.push(input.lines.map((line) => line.text));
      return { choice: "to_assistant", confidence: 1, ms: 1 };
    } });
    const seq = await journal.add({ kind: "owner_said", conv: "device", payload: { text: "你好" } });
    await decide("device", seq, "你好", new AbortController().signal).decision;
    expect(asked).toEqual([["天气怎么样", "我查一下。", "很长", "没有 heard 的旧行"]]);
    expect(JSON.stringify(await journal.others("telegram", 12, 200))).not.toContain(ANSWER);
    expect(JSON.stringify(await journal.lines("device", {}, 10_000))).not.toContain(ANSWER);
  } finally {
    await db.close();
  }
});

test("the [unheard] line takes its characters of the history window with two minds, and none with one mind or on Telegram", async () => {
  const db = await openDb(":memory:");
  try {
    const counts = async (conv: "device" | "telegram", oneMind: boolean) => {
      const journal = createJournal(db.database, Date.now, () => oneMind);
      return (await journal.history(conv, 400)).length;
    };
    for (const conv of ["device", "telegram"] as const) {
      const journal = createJournal(db.database);
      for (let n = 0; n < 6; n += 1) await journal.add({ kind: "agent_said", conv, payload: { reply_to: 0, full: "长".repeat(100), heard: "长".repeat(10), interrupted: true, mind: "brain" } });
    }
    expect(await counts("device", true)).toBe(6);
    expect(await counts("telegram", false)).toBe(6);
    expect(await counts("device", false)).toBe(1);
    // A wake that runs on after the switch counts in the mode it was admitted in.
    expect((await createJournal(db.database, Date.now, () => true).history("device", 400, false)).length).toBe(1);
  } finally {
    await db.close();
  }
});
