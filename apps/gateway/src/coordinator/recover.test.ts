// An unanswered owner_said is given to intake again, oldest first: Telegram at start with no bound, the board only its tail from before the process started (k-coord-1, k-devrecover-1).
import { expect, test } from "bun:test";
import { openDb } from "../db/open";
import { createJournal, type ThreadConv } from "./journal";
import { recoverUnanswered } from "./recover";
import { createIntake } from "./intake";
import { TELEGRAM_VOICE_TAG } from "../channels/telegram/telegram-tags";
import { PAGE_TEXT_TAG } from "../channels/page/conversations";
import type { TurnInput } from "../controller/turn";

test("only the unanswered Telegram messages are retaken, oldest first, with their own seq", async () => {
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database);
    const answered = await journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "[message_id 1]\nanswered" } });
    await journal.add({ kind: "agent_said", conv: "telegram", payload: { reply_to: answered, full: "ok" } });
    const failed = await journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "[message_id 2]\nfailed" } });
    await journal.add({ kind: "turn_failed", conv: "telegram", payload: { reply_to: failed, message: "x" } });
    const open1 = await journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "[message_id 3]\nopen one", tag: TELEGRAM_VOICE_TAG } });
    await journal.add({ kind: "owner_said", conv: "page", payload: { text: "page words" } });
    // A send outside a turn carries no reply_to: it answers nothing.
    await journal.add({ kind: "agent_said", conv: "telegram", payload: { full: "a task's end", source: "escalate" } });
    const open2 = await journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "[message_id 4]\nopen two" } });
    const retaken: [number, string, string | undefined][] = [];
    const count = await recoverUnanswered({
      conv: "telegram",
      database: db.database,
      retake: async (seq, text, tag) => {
        retaken.push([seq, text, tag]);
      },
      onStage: () => {},
    });
    expect(count).toBe(2);
    expect(retaken).toEqual([
      [open1, "[message_id 3]\nopen one", TELEGRAM_VOICE_TAG],
      [open2, "[message_id 4]\nopen two", undefined],
    ]);
  } finally {
    await db.close();
  }
});

test("a retaken message runs on its own row: no second owner_said, the reply answers the original seq, and a second start takes nothing", async () => {
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database);
    const original = await journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "[message_id 7]\nstill there?", tag: TELEGRAM_VOICE_TAG } });
    const inputs: TurnInput[] = [];
    const intake = createIntake({
      journal,
      talk: async function* (input) {
        inputs.push(input);
        yield "yes";
        await journal.add({ kind: "agent_said", conv: input.conv, payload: { reply_to: input.seq, full: "yes", heard: "yes", interrupted: false } });
      },
    });
    const turns: Promise<void>[] = [];
    // The channel's `retake`, reduced to intake's call with the row's seq and tag.
    const retake = async (seq: number, text: string, tag: string | undefined) => {
      const turn = (async () => {
        for await (const _ of intake.owner("telegram", text, { seq, ...(tag === undefined ? {} : { tag }) })) void _;
      })();
      turns.push(turn);
      await turn;
    };
    expect(await recoverUnanswered({ conv: "telegram", database: db.database, retake, onStage: () => {} })).toBe(1);
    await Promise.all(turns);
    expect(inputs.map((input) => [input.seq, input.text, input.tag])).toEqual([[original, "[message_id 7]\nstill there?", TELEGRAM_VOICE_TAG]]);
    const written = await db.database.all<{ seq: number; kind: string; payload: string }>("SELECT seq, kind, payload FROM ha_events ORDER BY seq");
    expect(written.filter((row) => row.kind === "owner_said").map((row) => row.seq)).toEqual([original]);
    expect(written.filter((row) => row.kind === "agent_said").map((row) => (JSON.parse(row.payload) as { reply_to: number }).reply_to)).toEqual([original]);
    let again = 0;
    expect(await recoverUnanswered({ conv: "telegram", database: db.database, retake: async () => void (again += 1), onStage: () => {} })).toBe(0);
    expect(again).toBe(0);
  } finally {
    await db.close();
  }
});

test("conv device hands only the unanswered device rows, oldest first, with their own seq", async () => {
  // Purpose: the board's recovery reads the device conversation only, not Telegram's or the page's.
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database);
    const answered = await journal.add({ kind: "owner_said", conv: "device", payload: { text: "answered" } });
    await journal.add({ kind: "agent_said", conv: "device", payload: { reply_to: answered, full: "ok", interrupted: false } });
    const failed = await journal.add({ kind: "owner_said", conv: "device", payload: { text: "failed" } });
    await journal.add({ kind: "turn_failed", conv: "device", payload: { reply_to: failed, message: "x" } });
    const open1 = await journal.add({ kind: "owner_said", conv: "device", payload: { text: "open one" } });
    await journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "a phone message" } });
    await journal.add({ kind: "owner_said", conv: "page", payload: { text: "page words" } });
    const open2 = await journal.add({ kind: "owner_said", conv: "device", payload: { text: "open two" } });
    const retaken: [number, string, string | undefined][] = [];
    const count = await recoverUnanswered({
      conv: "device",
      database: db.database,
      retake: async (seq, text, tag) => {
        retaken.push([seq, text, tag]);
      },
      onStage: () => {},
    });
    expect(count).toBe(2);
    expect(retaken).toEqual([
      [open1, "open one", undefined],
      [open2, "open two", undefined],
    ]);
  } finally {
    await db.close();
  }
});

test("with upToSeq the newest unanswered row at or below it is handed alone", async () => {
  // Purpose: the board's recovery answers one sentence: the newest board sentence from before the
  // restart, when nothing answered it (k-devrecover-1).
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database);
    const question = await journal.add({ kind: "owner_said", conv: "device", payload: { text: "what is the plan tonight" } });
    await journal.add({ kind: "owner_said", conv: "telegram", payload: { text: "a phone message" } });
    const retaken: [number, string, string | undefined][] = [];
    const count = await recoverUnanswered({
      conv: "device",
      database: db.database,
      upToSeq: 99,
      retake: async (seq, text, tag) => {
        retaken.push([seq, text, tag]);
      },
      onStage: () => {},
    });
    expect(count).toBe(1);
    expect(retaken).toEqual([[question, "what is the plan tonight", undefined]]);
  } finally {
    await db.close();
  }
});

test("with two unanswered device rows only the newer is handed", async () => {
  // Purpose: live, a newer sentence on voice replaces the older (busy.ts:26), so recovery answers
  // the newer one only.
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database);
    await journal.add({ kind: "owner_said", conv: "device", payload: { text: "older question" } });
    const newer = await journal.add({ kind: "owner_said", conv: "device", payload: { text: "newer question" } });
    const retaken: number[] = [];
    const count = await recoverUnanswered({
      conv: "device",
      database: db.database,
      upToSeq: newer,
      retake: async (seq) => {
        retaken.push(seq);
      },
      onStage: () => {},
    });
    expect(count).toBe(1);
    expect(retaken).toEqual([newer]);
  } finally {
    await db.close();
  }
});

test("a newest row above upToSeq hands nothing", async () => {
  // Purpose: a row above the bound was said in this process and has a turn of its own already.
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database);
    const before = await journal.add({ kind: "owner_said", conv: "device", payload: { text: "before the start" } });
    await journal.add({ kind: "owner_said", conv: "device", payload: { text: "said after the start" } });
    const retaken: number[] = [];
    const count = await recoverUnanswered({
      conv: "device",
      database: db.database,
      upToSeq: before,
      retake: async (seq) => {
        retaken.push(seq);
      },
      onStage: () => {},
    });
    expect(count).toBe(0);
    expect(retaken).toEqual([]);
  } finally {
    await db.close();
  }
});

test("an agent_said that replies to the newest row, interrupted or not, hands nothing", async () => {
  // Purpose: a cut spoken reply is still an answer (a cut is never queued again, kernel.md), and a
  // complete one is; the shutdown's restart no longer writes the row, the owner's cut still does.
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database);
    let retaken = 0;
    const take = () => recoverUnanswered({
      conv: "device",
      database: db.database,
      upToSeq: 99,
      retake: async () => void (retaken += 1),
      onStage: () => {},
    });
    // A cut spoken reply is still an answer: the owner cut it, and a cut is never repeated (kernel.md).
    const cut = await journal.add({ kind: "owner_said", conv: "device", payload: { text: "cut short" } });
    await journal.add({ kind: "agent_said", conv: "device", payload: { reply_to: cut, full: "part", heard: "part", interrupted: true } });
    expect(await take()).toBe(0);
    // A complete one is an answer too; the shutdown's restart no longer writes the row, the owner's cut still does.
    const whole = await journal.add({ kind: "owner_said", conv: "device", payload: { text: "answered whole" } });
    await journal.add({ kind: "agent_said", conv: "device", payload: { reply_to: whole, full: "all of it", interrupted: false } });
    expect(await take()).toBe(0);
    expect(retaken).toBe(0);
  } finally {
    await db.close();
  }
});

test("an agent_said whose reply_to is a later seq hands nothing", async () => {
  // Purpose: a reply to anything later than the newest sentence means the talk moved on; the older
  // sentence is not answered again.
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database);
    await journal.add({ kind: "owner_said", conv: "device", payload: { text: "a question left behind" } });
    const wake = await journal.add({ kind: "wake", conv: "device", payload: { text: "a routine's trigger" } });
    await journal.add({ kind: "agent_said", conv: "device", payload: { reply_to: wake, full: "the routine's reply", interrupted: false } });
    let retaken = 0;
    const count = await recoverUnanswered({
      conv: "device",
      database: db.database,
      upToSeq: 99,
      retake: async () => void (retaken += 1),
      onStage: () => {},
    });
    expect(count).toBe(0);
    expect(retaken).toBe(0);
  } finally {
    await db.close();
  }
});

test("conv page with upToSeq hands only the newest unanswered page row, and not a device row (k-lkpage-1)", async () => {
  // Purpose: verify recoverUnanswered handles conv 'page' with upToSeq and isolates it from 'device' rows.
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database);
    await journal.add({ kind: "owner_said", conv: "device", payload: { text: "device question" } });
    const pageRow = await journal.add({ kind: "owner_said", conv: "page", payload: { text: "page question" } });
    const retaken: [number, string, string | undefined][] = [];
    const count = await recoverUnanswered({
      conv: "page",
      database: db.database,
      upToSeq: pageRow,
      retake: async (seq, text, tag) => {
        retaken.push([seq, text, tag]);
      },
      onStage: () => {},
    });
    expect(count).toBe(1);
    expect(retaken).toEqual([[pageRow, "page question", undefined]]);
  } finally {
    await db.close();
  }
});

test("with skipTag a page-typed row is left out, and an untagged row of the thread is still retaken (k-pagechat-1)", async () => {
  // Purpose: a restart answers a thread's phone and tap rows in its topic, and never the words the owner
  // typed on the page; a button tap writes an `owner_said` with no tag, so an untagged row stays a candidate.
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database);
    const conv: ThreadConv = "thread:法语";
    await journal.add({ kind: "owner_said", conv, payload: { text: "typed on the page", tag: PAGE_TEXT_TAG } });
    const phoned = await journal.add({ kind: "owner_said", conv, payload: { text: "typed on the phone", tag: TELEGRAM_VOICE_TAG } });
    const tapped = await journal.add({ kind: "owner_said", conv, payload: { text: "[button 批准]" } });
    const retaken: number[] = [];
    const count = await recoverUnanswered({
      conv,
      database: db.database,
      skipTag: PAGE_TEXT_TAG,
      retake: async (seq) => {
        retaken.push(seq);
      },
      onStage: () => {},
    });
    expect(count).toBe(2);
    expect(retaken).toEqual([phoned, tapped]);
  } finally {
    await db.close();
  }
});

test("a message with picks is retaken for the ones left, and not once all replied, were recorded unavailable, or the sequence ended (evo-0a)", async () => {
  // Purpose: a restart between two members' turns asks only the second, and never replays a settled or stopped message.
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database);
    const conv: ThreadConv = "thread:id:1";
    const ask = async (text: string, to: string[]) => journal.add({ kind: "owner_said", conv, payload: { text, to } });
    const reply = (seq: number, speaker?: string, interrupted = false) =>
      journal.add({ kind: "agent_said", conv, payload: { reply_to: seq, full: "ok", interrupted, ...(speaker === undefined ? {} : { speaker }) } });
    const gone = (seq: number, names: string[], fallbackButler: boolean) =>
      journal.add({ kind: "member_unavailable", conv, payload: { text: names.join(", "), replyTo: seq, names, reason: "not_member", fallbackButler } });
    const failed = (seq: number) => journal.add({ kind: "turn_failed", conv, payload: { reply_to: seq, message: "x" } });

    const half = await ask("half", ["a", "b"]);
    await reply(half, "a");
    const both = await ask("both", ["a", "b"]);
    await reply(both, "a");
    await reply(both, "b");
    const withButler = await ask("butler too", ["butler", "a"]);
    await reply(withButler);
    await reply(withButler, "a");
    const fallbackDue = await ask("all gone, butler not yet", ["x"]);
    await gone(fallbackDue, ["x"], true);
    const fellBack = await ask("all gone, butler answered", ["x"]);
    await gone(fellBack, ["x"], true);
    await reply(fellBack);
    const oneGone = await ask("one gone", ["x", "b"]);
    await gone(oneGone, ["x"], false);
    const stopped = await ask("stopped", ["a", "b"]);
    await reply(stopped, "a", true);
    const broke = await ask("failed", ["a", "b"]);
    await failed(broke);
    const retried = await ask("failed once, then a replied", ["a", "b"]);
    await failed(retried);
    await reply(retried, "a");
    const untouched = await ask("untouched", ["a", "b"]);

    const taken: [number, unknown][] = [];
    const count = await recoverUnanswered({
      conv,
      database: db.database,
      retake: async (seq, _text, _tag, picked) => void taken.push([seq, picked]),
      onStage: () => {},
    });
    expect(taken).toEqual([
      [half, { to: ["b"], turnRan: true }],
      [fallbackDue, {}],
      [oneGone, { to: ["b"] }],
      [retried, { to: ["b"], turnRan: true }],
      [untouched, { to: ["a", "b"] }],
    ]);
    expect(count).toBe(5);
  } finally {
    await db.close();
  }
});

test("a retaken pick that left during the restart is recorded, and the butler stays out when another had replied (evo-0a)", async () => {
  // Purpose: intake runs only what recovery hands it; an earlier reply still counts as a turn that ran.
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database);
    const conv: ThreadConv = "thread:id:1";
    const seq = await journal.add({ kind: "owner_said", conv, payload: { text: "both", to: ["a", "b"] } });
    await journal.add({ kind: "agent_said", conv, payload: { reply_to: seq, full: "a says", interrupted: false, speaker: "a" } });
    const ran: (string | undefined)[] = [];
    const intake = createIntake({
      journal,
      isMember: () => false,
      talk: async function* (input) {
        ran.push(input.identity);
        yield "ok";
      },
    });
    const turns: Promise<void>[] = [];
    await recoverUnanswered({
      conv,
      database: db.database,
      retake: async (row, text, _tag, picked) => {
        turns.push((async () => {
          for await (const _ of intake.owner(conv, text, { seq: row, ...picked })) void _;
        })());
      },
      onStage: () => {},
    });
    await Promise.all(turns);
    expect(ran).toEqual([]);
    const rows = await db.database.all<{ payload: string }>("SELECT payload FROM ha_events WHERE kind = 'member_unavailable'");
    expect(rows.map((row) => JSON.parse(row.payload))).toEqual([{ text: "b", replyTo: seq, names: ["b"], reason: "not_member", fallbackButler: false }]);
  } finally {
    await db.close();
  }
});
