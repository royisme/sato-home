// The journal keeps one ordered table for every conversation: history, others and since each read only their own rows (k-coord-1); a cut spoken reply reads as what was heard (k-voicebusy-1); since skips the mouth's rows (k-mind-1).
import { expect, test } from "bun:test";
import { openDb } from "../db/open";
import { createJournal, LINE_KINDS, OTHERS_PER_THREAD_CAP, OTHERS_THREADS_MAX, saidText, type ConversationLine } from "./journal";

test("rows of two conversations interleave with increasing seq; history keeps its own after the newest reset", async () => {
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database, () => 1000);
    const seqs = [
      await journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "old" } }),
      await journal.add({ kind: "reset", conv: "telegram", payload: {} }),
      await journal.add({ kind: "owner_said", conv: "page", payload: { text: "page words" } }),
      await journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "hi" } }),
      await journal.add({ kind: "agent_said", conv: "telegram", payload: { full: "hello" } }),
      await journal.add({ kind: "turn_failed", conv: "telegram", payload: { reply_to: 4, message: "x" } }),
    ];
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);
    const history = await journal.history("telegram", 12000);
    expect(history.map((row) => [row.kind, row.payload])).toEqual([
      ["owner_said", { text: "hi" }],
      ["agent_said", { full: "hello" }],
    ]);
  } finally {
    await db.close();
  }
});

test("history keeps whole rows, newest first, within the budget", async () => {
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database);
    await journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "a".repeat(50) } });
    await journal.add({ kind: "agent_said", conv: "telegram", payload: { full: "b".repeat(30) } });
    await journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "c".repeat(30) } });
    const history = await journal.history("telegram", 70);
    // k-cachewindow-1: the first read re-anchors with a quarter of the budget (17) free, so room 53 holds one 30-character row, not two.
    expect(history.map((row) => row.kind)).toEqual(["owner_said"]);
    expect(history.map((row) => String(row.payload.full ?? row.payload.text).length)).toEqual([30]);
  } finally {
    await db.close();
  }
});

test("history keeps its first row until the window would pass the budget, then moves forward and holds three quarters (k-cachewindow-1)", async () => {
  // Purpose: with a budget of 400 and 30-character rows the window's head stays while rows are appended, jumps once the window would pass 400, and the window never holds more than 400.
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database);
    const heads: number[] = [];
    const sizes: number[] = [];
    const seqs: number[] = [];
    for (let index = 0; index < 20; index += 1) {
      seqs.push(await journal.add({ kind: "owner_said", conv: "device", payload: { text: String(index).padStart(2, "0").padEnd(30, "x") } }));
      const window = await journal.history("device", 400);
      heads.push(window[0]!.seq);
      sizes.push(window.reduce((sum, row) => sum + saidText(row).length, 0));
    }
    // Rows 1-13 fit 400 (390 characters): the head stays on row 1; row 14 would make 420, so the head moves to leave 300.
    expect(heads.slice(0, 13)).toEqual(Array<number>(13).fill(seqs[0]!));
    expect(heads[13]).toBe(seqs[4]!);
    expect(sizes[13]).toBe(300);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(400);
    // The head then stays on row 5 for the next rows that still fit (rows 5-17).
    expect(heads.slice(13, 17)).toEqual(Array<number>(4).fill(seqs[4]!));
  } finally {
    await db.close();
  }
});

test("two budgets of one conversation keep two heads, and the shorter window is the newest part of the longer (k-histmind-1)", async () => {
  // Purpose: the 100-character window and the 200-character window of one conversation each keep their own head, so the shorter one's move never moves the longer one's.
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database);
    const seqs: number[] = [];
    for (let index = 0; index < 30; index += 1) {
      seqs.push(await journal.add({ kind: "owner_said", conv: "device", payload: { text: String(index).padStart(2, "0").padEnd(10, "x") } }));
      const short = await journal.history("device", 100);
      const long = await journal.history("device", 200);
      const row = index + 1;
      if (row === 11) {
        expect(short[0]!.seq).toBe(seqs[4]!);
        expect(long[0]!.seq).toBe(seqs[0]!);
      }
      if (row === 20) expect(long.map((entry) => entry.seq)).toEqual(seqs.slice(0, 20));
      if (row === 21) expect(long.map((entry) => entry.seq)).toEqual(seqs.slice(6, 21));
      expect(short.map((entry) => entry.seq)).toEqual(long.map((entry) => entry.seq).slice(-short.length));
      expect(short.reduce((sum, entry) => sum + saidText(entry).length, 0)).toBeLessThanOrEqual(100);
      expect(long.reduce((sum, entry) => sum + saidText(entry).length, 0)).toBeLessThanOrEqual(200);
    }
  } finally {
    await db.close();
  }
});

test("history gives the newest row and the older whole rows that fit when the newest is longer than three quarters of the room (k-cachewindow-1)", async () => {
  // Purpose: a newest row that fits the room but not the room less a quarter is kept, as before the step rule.
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database);
    for (let index = 0; index < 3; index += 1) await journal.add({ kind: "owner_said", conv: "device", payload: { text: "o".repeat(30) } });
    await journal.add({ kind: "agent_said", conv: "device", payload: { full: "n".repeat(350) } });
    const window = await journal.history("device", 400);
    expect(window.map((row) => saidText(row).length)).toEqual([30, 350]);
  } finally {
    await db.close();
  }
});

test("history with a summary fits the budget minus the summary's text (k-cachewindow-1)", async () => {
  // Purpose: the summary's characters come off the room, so summary plus rows stay within the budget.
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database);
    await journal.add({ kind: "summary", conv: "device", payload: { text: "s".repeat(100), through: 0 } });
    for (let index = 0; index < 20; index += 1) await journal.add({ kind: "owner_said", conv: "device", payload: { text: "r".repeat(30) } });
    const window = await journal.history("device", 400);
    expect(window[0]!.kind).toBe("summary");
    // Room 300 less a quarter of it (75) is 225: seven rows of 30.
    expect(window.slice(1)).toHaveLength(7);
    expect(window.reduce((sum, row) => sum + saidText(row).length, 0)).toBeLessThanOrEqual(400);
  } finally {
    await db.close();
  }
});

test("history with a long summary still leaves a step, and the head holds across an append (k-cachewindow-1)", async () => {
  // Purpose: the step comes from the room the summary leaves, so a 280-character summary under a budget of 400 re-anchors at 90 characters of rows, not at none, and the next append keeps the head.
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database);
    await journal.add({ kind: "summary", conv: "device", payload: { text: "s".repeat(280), through: 0 } });
    for (let index = 0; index < 20; index += 1) await journal.add({ kind: "owner_said", conv: "device", payload: { text: "r".repeat(10) } });
    const first = await journal.history("device", 400);
    const rows = first.slice(1);
    // Room 120 less a quarter of it (30) is 90: nine rows of 10.
    expect(rows).toHaveLength(9);
    await journal.add({ kind: "owner_said", conv: "device", payload: { text: "r".repeat(10) } });
    const second = await journal.history("device", 400);
    expect(second[1]!.seq).toBe(rows[0]!.seq);
    expect(second.slice(1)).toHaveLength(10);
  } finally {
    await db.close();
  }
});

test("a new journal re-anchors on its first history call, as after a restart (k-cachewindow-1)", async () => {
  // Purpose: the anchor lives in memory only, so a second journal over the same rows starts its window afresh.
  const db = await openDb(":memory:");
  try {
    const first = createJournal(db.database);
    const seqs: number[] = [];
    for (let index = 0; index < 12; index += 1) {
      seqs.push(await first.add({ kind: "owner_said", conv: "device", payload: { text: "r".repeat(30) } }));
      await first.history("device", 400);
    }
    expect((await first.history("device", 400))[0]!.seq).toBe(seqs[0]!);
    expect((await createJournal(db.database).history("device", 400))[0]!.seq).toBe(seqs[2]!);
  } finally {
    await db.close();
  }
});

test("others returns the newest 12 rows of the other conversations, cut to 200, oldest first", async () => {
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database);
    for (let index = 0; index < 15; index += 1) {
      await journal.add({ kind: "owner_said", conv: "page", payload: { text: `${index}:${"x".repeat(300)}` } });
    }
    await journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "mine" } });
    await journal.add({ kind: "task_state", conv: null, task: "t-1", payload: { state: "running" } });
    const others = await journal.others("telegram", 12, 200);
    expect(others).toHaveLength(12);
    expect(others.every((line) => line.conv === "page" && line.text.length === 200)).toBe(true);
    expect(others[0]!.text.startsWith("3:")).toBe(true);
    expect(others.at(-1)!.text.startsWith("14:")).toBe(true);
  } finally {
    await db.close();
  }
});

test("since returns the task rows written after the conversation's newest agent_said", async () => {
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database);
    await journal.add({ kind: "task_state", conv: null, task: "t-1", payload: { state: "running" } });
    await journal.add({ kind: "agent_said", conv: "telegram", payload: { full: "ok" } });
    await journal.add({ kind: "task_result", conv: null, task: "t-1", payload: { text: "done" } });
    await journal.add({ kind: "agent_said", conv: "page", payload: { full: "page reply" } });
    const since = await journal.since("telegram");
    expect(since.map((row) => [row.kind, row.task])).toEqual([["task_result", "t-1"]]);
  } finally {
    await db.close();
  }
});

// Purpose: a routine_change audit row has conv NULL like a task row, but a brain turn's since never carries it (evo-review-fixes).
test("since skips the routine_change audit rows", async () => {
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database);
    await journal.add({ kind: "routine_change", conv: null, payload: { id: "rt-1", space: null, change: "added", revision: 0 } });
    await journal.add({ kind: "task_result", conv: null, task: "t-1", payload: { text: "done" } });
    expect((await journal.since("telegram")).map((row) => row.kind)).toEqual(["task_result"]);
  } finally {
    await db.close();
  }
});

test("since ignores the mouth's rows", async () => {
  // k-mind-1: a brain turn sees the task rows its mouth saw, so `since` counts from the newest row that is not the mouth's.
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database);
    await journal.add({ kind: "agent_said", conv: "telegram", payload: { full: "brain", mind: "brain" } });
    await journal.add({ kind: "task_state", conv: null, task: "t-1", payload: { state: "running" } });
    await journal.add({ kind: "agent_said", conv: "telegram", payload: { full: "mouth", mind: "mouth" } });
    await journal.add({ kind: "task_result", conv: null, task: "t-1", payload: { text: "done" } });
    expect((await journal.since("telegram")).map((row) => row.kind)).toEqual(["task_state", "task_result"]);
    // A row with no mind (written before k-mind-1) still counts as the brain's.
    await journal.add({ kind: "agent_said", conv: "telegram", payload: { full: "old" } });
    expect(await journal.since("telegram")).toEqual([]);
  } finally {
    await db.close();
  }
});

test("history returns wake rows with their text, and others leaves out a row with empty text (k-self-1)", async () => {
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database, () => 1000);
    await journal.add({ kind: "wake", conv: "self", payload: { rows: ["n-1"], text: "[wake] facts" } });
    await journal.add({ kind: "agent_said", conv: "self", payload: { full: "kept" } });
    await journal.add({ kind: "note", conv: "telegram", payload: { rows: ["n-0"] } });
    await journal.add({ kind: "note", conv: "telegram", payload: { to: "self", text: "a note", row: "note-telegram-1:1" } });
    const history = await journal.history("self", 12000);
    expect(history.map((row) => [row.kind, row.payload.text ?? row.payload.full])).toEqual([["wake", "[wake] facts"], ["agent_said", "kept"]]);
    const others = await journal.others("page", 12, 200);
    // The trigger note of k-deliver-1 has no text and is left out; a wake row is not an `others` kind.
    expect(others.map((line) => [line.conv, line.kind, line.text])).toEqual([
      ["self", "agent_said", "kept"],
      ["telegram", "note", "a note"],
    ]);
  } finally {
    await db.close();
  }
});

test("heard marks only the agent_said of that reply_to as cut, and saidText reads its heard text (k-voicebusy-1)", async () => {
  // Purpose: a spoken reply cut after its row was written becomes, in the history, what the owner heard.
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database, () => 1000);
    await journal.add({ kind: "agent_said", conv: "device", payload: { reply_to: 1, full: "first reply", heard: "first reply", interrupted: false } });
    await journal.add({ kind: "agent_said", conv: "device", payload: { reply_to: 3, full: "a long spoken reply", heard: "a long spoken reply", interrupted: false } });
    await journal.add({ kind: "agent_said", conv: "page", payload: { reply_to: 3, full: "page reply", heard: "page reply", interrupted: false } });
    await journal.heard("device", 3, "a long");
    await journal.heard("device", 99, "no such row");
    const history = await journal.history("device", 12000);
    expect(history.map((row) => row.payload)).toEqual([
      { reply_to: 1, full: "first reply", heard: "first reply", interrupted: false },
      { reply_to: 3, full: "a long spoken reply", heard: "a long", interrupted: true },
    ]);
    expect(history.map(saidText)).toEqual(["first reply", "a long"]);
    expect((await journal.history("page", 12000)).map((row) => row.payload)).toEqual([
      { reply_to: 3, full: "page reply", heard: "page reply", interrupted: false },
    ]);
  } finally {
    await db.close();
  }
});

test("heard that comes before its row is written into that conversation's next row of that reply_to, once (d-issues-2, #135)", async () => {
  // Purpose: an early heard report is keyed by (conv, replyTo), ignores other reply_to and other conversations, writes into the matching row with interrupted: true, and is consumed once.
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database, () => 1000);
    await journal.heard("device", 5, "找到了，");
    await journal.add({ kind: "agent_said", conv: "device", payload: { reply_to: 6, full: "X", heard: "X", interrupted: true, mind: "mouth" } });
    await journal.add({ kind: "agent_said", conv: "page", payload: { reply_to: 5, full: "P", heard: "P", interrupted: false, mind: "mouth" } });
    await journal.add({
      kind: "agent_said",
      conv: "device",
      payload: { reply_to: 5, full: "找到了，这个命令叫 voice-notes。", heard: "", interrupted: true, mind: "mouth" },
    });
    await journal.add({ kind: "agent_said", conv: "device", payload: { reply_to: 5, full: "B", heard: "B", interrupted: false, mind: "mouth" } });
    const device = await journal.history("device", 12000);
    expect(device.map((row) => [row.payload.reply_to, row.payload.heard, row.payload.interrupted])).toEqual([
      [6, "X", true],
      [5, "找到了，", true],
      [5, "B", false],
    ]);
    const page = await journal.history("page", 12000);
    expect(page.map((row) => [row.payload.reply_to, row.payload.heard, row.payload.interrupted])).toEqual([
      [5, "P", false],
    ]);
  } finally {
    await db.close();
  }
});

test("heard of a reply written whole marks it cut and keeps nothing (d-issues-2, #135)", async () => {
  // Purpose: a report arriving after an agent_said row written whole updates it to heard + interrupted: true and parks nothing for a later row of the same reply_to.
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database, () => 1000);
    await journal.add({
      kind: "agent_said",
      conv: "device",
      payload: { reply_to: 5, full: "找到了，这个命令叫 voice-notes。", heard: "找到了，这个命令叫 voice-notes。", interrupted: false, mind: "mouth" },
    });
    await journal.heard("device", 5, "找到了，");
    await journal.add({ kind: "agent_said", conv: "device", payload: { reply_to: 5, full: "B", heard: "B", interrupted: false, mind: "mouth" } });
    const device = await journal.history("device", 12000);
    expect(device.map((row) => [row.payload.heard, row.payload.interrupted])).toEqual([
      ["找到了，", true],
      ["B", false],
    ]);
  } finally {
    await db.close();
  }
});

test("lines with no position returns the newest whole rows that fit, oldest first; other conversations, task rows and empty texts never return (k-convread-1)", async () => {
  // Purpose: a read of a conversation keeps only that conversation's line kinds, whole, newest first up to the budget.
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database, () => 1000);
    const seqs = [
      await journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "one" } }),
      await journal.add({ kind: "agent_said", conv: "telegram", payload: { full: "two" } }),
      await journal.add({ kind: "wake", conv: "telegram", payload: { text: "[wake] three" } }),
      await journal.add({ kind: "owner_said", conv: "page", payload: { text: "another conversation" } }),
      await journal.add({ kind: "task_result", conv: null, task: "t-1", payload: { text: "a task result" } }),
      await journal.add({ kind: "note", conv: "telegram", payload: {} }),
      await journal.add({ kind: "command", conv: "telegram", payload: { fact: "four" } }),
      await journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "five" } }),
    ];
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    // Budget 20: five (4) + four (4) + [wake] three (12) = 20 characters fit; one and two do not.
    const { rows, older, newer } = await journal.lines("telegram", {}, 20);
    expect(rows.map((row) => [row.seq, row.kind, row.text, row.missing])).toEqual([
      [seqs[2], "wake", "[wake] three", 0],
      [seqs[6], "command", "four", 0],
      [seqs[7], "owner_said", "five", 0],
    ]);
    expect(older).toBe(true);
    expect(newer).toBe(false);
  } finally {
    await db.close();
  }
});

test("before and after page without a gap and without a repeat across three reads (k-convread-1)", async () => {
  // Purpose: the two positions page the same ladder of line ids: newest page, then before twice, then after back up.
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database, () => 1000);
    const ids: number[] = [];
    for (let index = 0; index < 12; index += 1) {
      ids.push(await journal.add({ kind: "owner_said", conv: "page", payload: { text: `w${index.toString().padStart(2, "0")}` } }));
    }
    const seqs = (rows: ConversationLine[]) => rows.map((row) => row.seq);
    // Four 3-character lines per 12-character page.
    const newest = await journal.lines("page", {}, 12);
    expect(seqs(newest.rows)).toEqual(ids.slice(8));
    expect(newest.older).toBe(true);
    expect(newest.newer).toBe(false);
    const middle = await journal.lines("page", { before: newest.rows[0]!.seq }, 12);
    expect(seqs(middle.rows)).toEqual(ids.slice(4, 8));
    expect(middle.older).toBe(true);
    expect(middle.newer).toBe(true);
    const oldest = await journal.lines("page", { before: middle.rows[0]!.seq }, 12);
    expect(seqs(oldest.rows)).toEqual(ids.slice(0, 4));
    expect(oldest.older).toBe(false);
    expect(oldest.newer).toBe(true);
    const seen = [...newest.rows, ...middle.rows, ...oldest.rows].map((row) => row.seq);
    // No repeat, and no gap: the three pages together are every line id once.
    expect(new Set(seen).size).toBe(seen.length);
    expect([...seen].sort((a, b) => a - b)).toEqual(ids);
    // after walks the same ladder back up without a gap or a repeat.
    const up = await journal.lines("page", { after: oldest.rows.at(-1)!.seq }, 12);
    expect(seqs(up.rows)).toEqual(ids.slice(4, 8));
    const top = await journal.lines("page", { after: up.rows.at(-1)!.seq }, 12);
    expect(seqs(top.rows)).toEqual(ids.slice(8));
    expect(top.newer).toBe(false);
  } finally {
    await db.close();
  }
});

test("a single row longer than chars comes back cut with missing (k-convread-1)", async () => {
  // Purpose: a read always moves forward: the only row that may come back cut is the first one taken.
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database, () => 1000);
    await journal.add({ kind: "owner_said", conv: "device", payload: { text: "x".repeat(500) } });
    await journal.add({ kind: "agent_said", conv: "device", payload: { full: "tail" } });
    // Newest first: the short tail row is the first taken and fits; the 500-character row does not, so it is left out whole.
    const read = await journal.lines("device", {}, 200);
    expect(read.rows.map((row) => [row.kind, row.text, row.missing])).toEqual([["agent_said", "tail", 0]]);
    expect(read.older).toBe(true);
    expect(read.newer).toBe(false);
    // With after, the oldest row is the first taken: the tail is whole and the long row is cut after it.
    const fromStart = await journal.lines("device", { after: 0 }, 200);
    expect(fromStart.rows).toHaveLength(1);
    expect(fromStart.rows[0]!.text).toBe("x".repeat(200));
    expect(fromStart.rows[0]!.missing).toBe(300);
  } finally {
    await db.close();
  }
});

test("older and newer are right at both ends and for an empty conversation; the position stands in when no row returns (k-convread-1)", async () => {
  // Purpose: the flags state what a following read would find on each side of the window.
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database, () => 1000);
    const first = await journal.add({ kind: "owner_said", conv: "self", payload: { text: "only line" } });
    const whole = await journal.lines("self", {}, 4000);
    expect(whole).toEqual({ rows: [{ seq: first, at: 1000, kind: "owner_said", text: "only line", missing: 0 }], older: false, newer: false });
    const beforeOldest = await journal.lines("self", { before: first }, 4000);
    expect(beforeOldest.rows).toEqual([]);
    expect(beforeOldest.older).toBe(false);
    expect(beforeOldest.newer).toBe(true);
    const afterNewest = await journal.lines("self", { after: first }, 4000);
    expect(afterNewest.rows).toEqual([]);
    expect(afterNewest.older).toBe(true);
    expect(afterNewest.newer).toBe(false);
    // An empty conversation has nothing on either side.
    const empty = await journal.lines("telegram", {}, 4000);
    expect(empty).toEqual({ rows: [], older: false, newer: false });
  } finally {
    await db.close();
  }
});

test("LINE_KINDS holds exactly the read's kinds (k-convread-1, k-compact-1)", async () => {
  // Purpose: the exported constant is the one list the read and its callers share.
  expect([...LINE_KINDS]).toEqual(["owner_said", "agent_said", "wake", "note", "command", "summary"]);
});

test("history with a summary returns the summary first, then lines above through, within the remaining budget (k-compact-1)", async () => {
  // Purpose: summary replaces lines up to through, counts against budgetChars, is replaced by a newer summary, and is dropped by reset.
  const db = await openDb(":memory:");
  try {
    let at = 1000;
    const journal = createJournal(db.database, () => { at += 1000; return at; });
    const s1 = await journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "1111111111" } }); // 10 chars
    const s2 = await journal.add({ kind: "agent_said", conv: "telegram", payload: { full: "2222222222" } }); // 10 chars
    const s3 = await journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "3333333333" } }); // 10 chars
    const s4 = await journal.add({ kind: "agent_said", conv: "telegram", payload: { full: "4444444444" } }); // 10 chars
    await journal.add({ kind: "summary", conv: "telegram", payload: { text: "sum12", through: s2 } }); // 5 chars
    // Budget 15: summary takes 5, leaving 10: only s4 fits, s3 is left out of the window.
    const tight = await journal.history("telegram", 15);
    expect(tight.map((row) => [row.kind, saidText(row)])).toEqual([
      ["summary", "sum12"],
      ["agent_said", "4444444444"],
    ]);
    // Budget 40 on a new journal (k-cachewindow-1: the first journal's anchor stays on s4): room 35 less a quarter of it (8) is 27, so summary (5) + s3 (10) + s4 (10) fit; s1 and s2 stay omitted.
    const wide = await createJournal(db.database).history("telegram", 40);
    expect(wide.map((row) => [row.kind, saidText(row)])).toEqual([
      ["summary", "sum12"],
      ["owner_said", "3333333333"],
      ["agent_said", "4444444444"],
    ]);
    // A second summary replaces the first, and newer lines written before it (seq < summary.seq, seq > through) stay in history.
    const s5 = await journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "55555" } });
    await journal.add({ kind: "summary", conv: "telegram", payload: { text: "sum13", through: s3 } });
    const afterSecond = await journal.history("telegram", 12000);
    expect(afterSecond.map((row) => [row.seq, row.kind, saidText(row)])).toEqual([
      [afterSecond[0]!.seq, "summary", "sum13"],
      [s4, "agent_said", "4444444444"],
      [s5, "owner_said", "55555"],
    ]);
    expect(afterSecond[0]!.seq).toBeGreaterThan(s5);
    expect(s1).toBeLessThan(s2);
    // A reset drops the summary and every line before the reset.
    await journal.add({ kind: "reset", conv: "telegram", payload: {} });
    await journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "fresh" } });
    expect((await journal.history("telegram", 12000)).map((row) => [row.kind, saidText(row)])).toEqual([
      ["owner_said", "fresh"],
    ]);
  } finally {
    await db.close();
  }
});

test("pending returns through, seq bounds, lines, chars and lastAt with no summary, with a summary and after reset (k-compact-1)", async () => {
  // Purpose: pending reads the unsummarized tail of owner_said, agent_said and wake rows above max(reset, through).
  const db = await openDb(":memory:");
  try {
    let clock = 1000;
    const journal = createJournal(db.database, () => { clock += 500; return clock; });
    expect(await journal.pending("page")).toEqual({
      through: undefined,
      first: undefined,
      last: undefined,
      lines: 0,
      chars: 0,
      lastAt: undefined,
    });
    const l1 = await journal.add({ kind: "owner_said", conv: "page", payload: { text: "abcd" } }); // at 1500, 4
    await journal.add({ kind: "command", conv: "page", payload: { fact: "ignored" } }); // at 2000
    const l2 = await journal.add({ kind: "wake", conv: "page", payload: { text: "123456" } }); // at 2500, 6
    await journal.add({ kind: "agent_said", conv: "page", payload: { full: "full text", heard: "ok", interrupted: true } }); // at 3000, 2 (saidText)
    const l3 = l2 + 1;
    expect(await journal.pending("page")).toEqual({
      through: undefined,
      first: l1,
      last: l3,
      lines: 3,
      chars: 12,
      lastAt: 3000,
    });
    await journal.add({ kind: "summary", conv: "page", payload: { text: "sum", through: l2 } }); // at 3500
    expect(await journal.pending("page")).toEqual({
      through: l2,
      first: l3,
      last: l3,
      lines: 1,
      chars: 2,
      lastAt: 3000,
    });
    await journal.add({ kind: "summary", conv: "page", payload: { text: "all", through: l3 } }); // at 4000
    expect(await journal.pending("page")).toEqual({
      through: l3,
      first: undefined,
      last: undefined,
      lines: 0,
      chars: 0,
      lastAt: undefined,
    });
    await journal.add({ kind: "reset", conv: "page", payload: {} }); // at 4500
    const l4 = await journal.add({ kind: "owner_said", conv: "page", payload: { text: "new" } }); // at 5000
    expect(await journal.pending("page")).toEqual({
      through: undefined,
      first: l4,
      last: l4,
      lines: 1,
      chars: 3,
      lastAt: 5000,
    });
  } finally {
    await db.close();
  }
});

test("newest returns the newest owner_said, agent_said or wake row's seq and at, ignoring newer note or summary rows (k-idle-1)", async () => {
  // Purpose: newest finds the conversation's latest HISTORY_KINDS row on ha_events_conv regardless of floor or trailing metadata rows.
  const db = await openDb(":memory:");
  try {
    let clock = 1000;
    const journal = createJournal(db.database, () => { clock += 500; return clock; });
    expect(await journal.newest("page")).toBeUndefined();
    await journal.add({ kind: "note", conv: "page", payload: { text: "trigger only" } }); // at 1500
    await journal.add({ kind: "command", conv: "page", payload: { fact: "cmd" } }); // at 2000
    expect(await journal.newest("page")).toBeUndefined();

    await journal.add({ kind: "owner_said", conv: "page", payload: { text: "hi" } }); // at 2500
    await journal.add({ kind: "agent_said", conv: "page", payload: { full: "hello" } }); // at 3000
    const wakeSeq = await journal.add({ kind: "wake", conv: "page", payload: { text: "woke" } }); // at 3500
    await journal.add({ kind: "note", conv: "page", payload: { text: "later note" } }); // at 4000
    await journal.add({ kind: "summary", conv: "page", payload: { text: "sum", through: wakeSeq } }); // at 4500
    await journal.add({ kind: "reset", conv: "page", payload: {} }); // at 5000

    expect(await journal.newest("page")).toEqual({ seq: wakeSeq, at: 3500 });
    expect(await journal.newest("telegram")).toBeUndefined();
  } finally {
    await db.close();
  }
});

test("others and lines carry the speaker of a bot's agent_said row and none for the butler's or another kind (k-bot-1)", async () => {
  // Purpose: prove the speaker reaches the readers that name lines, and a row without one reads as before.
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database, () => 1000);
    // An owner row of another thread, since one thread now gives at most OTHERS_PER_THREAD_CAP lines (k-otherscope-1).
    await journal.add({ kind: "owner_said", conv: "thread:面试", payload: { text: "hi", speaker: "x" } });
    const said = await journal.add({ kind: "owner_said", conv: "thread:法语", payload: { text: "早", speaker: "x" } });
    await journal.add({ kind: "agent_said", conv: "thread:法语", payload: { full: "salut", reply_to: said, speaker: "a" } });
    await journal.add({ kind: "agent_said", conv: "thread:法语", payload: { full: "bonjour", reply_to: said } });
    const others = await journal.others("telegram", 12, 200);
    expect(others.map((line) => line.speaker)).toEqual([undefined, "a", undefined]);
    expect(others.map((line) => "speaker" in line)).toEqual([false, true, false]);
    const { rows } = await journal.lines("thread:法语", {}, 4000);
    expect(rows.map((line) => "speaker" in line ? line.speaker : null)).toEqual([null, "a", null]);
  } finally {
    await db.close();
  }
});

test("a thread turn's others leaves out the other threads and keeps every conversation that is not a thread (k-otherscope-1)", async () => {
  // Purpose: a thread never reads a sibling thread's lines in [others], but still reads telegram, device, page, chat and self.
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database, () => 1000);
    await journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "tg" } });
    await journal.add({ kind: "owner_said", conv: "thread:id:2", payload: { text: "sibling" } });
    await journal.add({ kind: "owner_said", conv: "device", payload: { text: "dev" } });
    await journal.add({ kind: "agent_said", conv: "page", payload: { full: "pg" } });
    await journal.add({ kind: "owner_said", conv: "thread:id:1", payload: { text: "mine" } });
    await journal.add({ kind: "owner_said", conv: "chat", payload: { text: "ch" } });
    await journal.add({ kind: "agent_said", conv: "self", payload: { full: "me" } });
    await journal.add({ kind: "owner_said", conv: "thread:id:3", payload: { text: "sibling 2" } });
    const others = await journal.others("thread:id:1", 12, 200);
    expect(others.map((line) => [line.conv, line.text])).toEqual([
      ["telegram", "tg"], ["device", "dev"], ["page", "pg"], ["chat", "ch"], ["self", "me"],
    ]);
  } finally {
    await db.close();
  }
});

test("an owner or self turn's others caps thread lines per thread and in all, keeps the rest for other conversations, oldest first (k-otherscope-1)", async () => {
  // Purpose: a chatty thread takes at most OTHERS_PER_THREAD_CAP slots and all threads at most OTHERS_THREADS_MAX, so cross-channel lines keep n - OTHERS_THREADS_MAX slots.
  expect([OTHERS_PER_THREAD_CAP, OTHERS_THREADS_MAX]).toEqual([2, 4]);
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database, () => 1000);
    for (let index = 0; index < 10; index += 1) await journal.add({ kind: "owner_said", conv: "device", payload: { text: `d${index}` } });
    for (const thread of ["a", "b", "c"]) {
      for (let index = 0; index < 20; index += 1) await journal.add({ kind: "owner_said", conv: `thread:id:${thread}`, payload: { text: `${thread}${index}` } });
    }
    for (const conv of ["telegram", "self"] as const) {
      const others = await journal.others(conv, 12, 200);
      expect(others.map((line) => line.text)).toEqual(["d2", "d3", "d4", "d5", "d6", "d7", "d8", "d9", "b18", "b19", "c18", "c19"]);
      expect(others.map((line) => line.seq)).toEqual(others.map((line) => line.seq).sort((x, y) => x - y));
    }
    // With n below the thread cap, the thread lines never exceed n.
    expect((await journal.others("telegram", 3, 200)).map((line) => line.text)).toEqual(["b19", "c18", "c19"]);
  } finally {
    await db.close();
  }
});

test("an owner or self turn's others still shows bounded thread lines when no other conversation has lines (k-otherscope-1)", async () => {
  // Purpose: with only thread rows, the owner and self turns see the newest two of each thread, four in all.
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database, () => 1000);
    for (const thread of ["a", "b"]) {
      for (let index = 0; index < 5; index += 1) await journal.add({ kind: "owner_said", conv: `thread:id:${thread}`, payload: { text: `${thread}${index}` } });
    }
    for (const conv of ["telegram", "self"] as const) {
      expect((await journal.others(conv, 12, 200)).map((line) => [line.conv, line.text])).toEqual([
        ["thread:id:a", "a3"], ["thread:id:a", "a4"], ["thread:id:b", "b3"], ["thread:id:b", "b4"],
      ]);
    }
    expect(await journal.others("telegram", 0, 200)).toEqual([]);
  } finally {
    await db.close();
  }
});
