// Intake orders and retries turns, applies voice busy and cut rules, writes think rows only for the mouth, and gives one-mind voice a single brain turn and a wake held until idle (k-coord-1, k-voicebusy-1, k-handoff-1, k-onemind-1).
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCurrentTools } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { openDb } from "../db/open";
import { turnStream } from "../agent/conversation-fixture";
import { fakeConversation, testOwnerTurns } from "../../test/harness";
import { createController, type TurnInput } from "../controller/turn";
import { MOUTH_LINE } from "../controller/context";
import { createJournal, PAGE_LINE_KINDS, type Conv, type Journal } from "./journal";
import { createIntake, QUIET_TAIL_MS, type JudgeDecision } from "./intake";
import { claimOwnerWords, clearOwnerWords, recentOwnerWords } from "../executor/owner-words";
import { createReviewer } from "../executor/reviewer";
import { TELEGRAM_TAG } from "../channels/telegram/telegram-tags";
import { handOffTools } from "../controller/hand-off";
import { createNotifier } from "../reach/notify";
import { createDelivery } from "./delivery";

/** A gate a scripted turn waits on until the test opens it. */
const gate = () => {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
};

const drain = async (stream: AsyncIterable<string>): Promise<string> => {
  let said = "";
  for await (const delta of stream) said += delta;
  return said;
};

const rows = (database: Awaited<ReturnType<typeof openDb>>["database"]) =>
  database.all<{ seq: number; kind: string; conv: string; payload: string }>("SELECT seq, kind, conv, payload FROM ha_events ORDER BY seq");

/** The turn as `controller/turn.ts` ends it: its words, then its `agent_said` row. */
const scriptedTalk = (journal: Journal, gates: Map<string, Promise<void>>, log: string[]) =>
  async function* (input: TurnInput): AsyncIterable<string> {
    const replied = await journal.history(input.conv, 12000);
    log.push(`start ${input.text} after ${replied.filter((row) => row.kind === "agent_said").length} replies`);
    await gates.get(input.text);
    yield `re:${input.text}`;
    await journal.add({ kind: "agent_said", conv: input.conv, payload: { reply_to: input.seq, full: `re:${input.text}`, heard: `re:${input.text}`, interrupted: false } });
  };

test("three Telegram messages sent while a turn runs give three turns in arrival order, each after the previous agent_said", async () => {
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database);
    const first = gate();
    const log: string[] = [];
    const intake = createIntake({
      journal,
      talk: scriptedTalk(journal, new Map([["m1", first.opened]]), log),
    });
    const answers = [drain(intake.owner("telegram", "m1"))];
    await new Promise((resolve) => setTimeout(resolve, 5));
    answers.push(drain(intake.owner("telegram", "m2")), drain(intake.owner("telegram", "m3")), drain(intake.owner("telegram", "m4")));
    await new Promise((resolve) => setTimeout(resolve, 5));
    // The first turn is held: the three later messages are written at once and wait.
    expect(log).toEqual(["start m1 after 0 replies"]);
    expect((await rows(db.database)).map((row) => row.kind)).toEqual(["owner_said", "owner_said", "owner_said", "owner_said"]);
    first.open();
    expect(await Promise.all(answers)).toEqual(["re:m1", "re:m2", "re:m3", "re:m4"]);
    expect(log).toEqual(["start m1 after 0 replies", "start m2 after 1 replies", "start m3 after 2 replies", "start m4 after 3 replies"]);
    const written = await rows(db.database);
    const owner = written.filter((row) => row.kind === "owner_said").map((row) => row.seq);
    const replies = written.filter((row) => row.kind === "agent_said").map((row) => (JSON.parse(row.payload) as { reply_to: number }).reply_to);
    expect(replies).toEqual(owner);
  } finally {
    await db.close();
  }
});

test("a Telegram turn is answered while a page turn on the old path is still running", async () => {
  const db = await openDb(":memory:");
  try {
    const llm = fakeConversation();
    const page = gate();
    llm.conversation.submit = () => turnStream((async function* (): AsyncIterable<string> {
      await page.opened;
      yield "page reply";
    })());
    const ownerTurns = testOwnerTurns({ conversation: llm.conversation });
    const pageTurn = drain(ownerTurns.ownerTurn("page words"));
    const journal = createJournal(db.database);
    const intake = createIntake({ journal, talk: scriptedTalk(journal, new Map(), []) });
    expect(await drain(intake.owner("telegram", "phone words"))).toBe("re:phone words");
    page.open();
    expect(await pageTurn).toBe("page reply");
  } finally {
    await db.close();
  }
});

test("a turn that fails twice writes two turn_failed rows and throws; one that fails once is answered", async () => {
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database);
    let failures = 0;
    const intake = createIntake({
      journal,
      talk: async function* (input) {
        if (input.text === "always" || failures === 0) {
          failures += 1;
          throw new Error(`boom ${failures}`);
        }
        yield "fine";
        await journal.add({ kind: "agent_said", conv: input.conv, payload: { reply_to: input.seq, full: "fine", heard: "fine", interrupted: false } });
      },
    });
    expect(await drain(intake.owner("telegram", "once"))).toBe("fine");
    await expect(drain(intake.owner("telegram", "always"))).rejects.toThrow("boom 3");
    const written = (await rows(db.database)).map((row) => [row.kind, JSON.parse(row.payload) as Record<string, unknown>]);
    expect(written).toEqual([
      ["owner_said", { text: "once" }],
      ["turn_failed", { reply_to: 1, message: "boom 1" }],
      ["agent_said", { reply_to: 1, full: "fine", heard: "fine", interrupted: false }],
      ["owner_said", { text: "always" }],
      ["turn_failed", { reply_to: 4, message: "boom 2" }],
      ["turn_failed", { reply_to: 4, message: "boom 3" }],
    ]);
  } finally {
    await db.close();
  }
});

test("a failed attempt calls onAttemptFailed after its text and before the retry's; two failures call it twice and throw (k-agentloop-1)", async () => {
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database);
    let attempts = 0;
    const intake = createIntake({
      journal,
      talk: async function* (input) {
        attempts += 1;
        if (input.text === "always" || attempts === 1) {
          yield "junk";
          throw new Error("model call failed");
        }
        yield "ok";
        await journal.add({ kind: "agent_said", conv: input.conv, payload: { reply_to: input.seq, full: "ok", heard: "ok", interrupted: false } });
      },
    });
    const seen: string[] = [];
    const take = async (stream: AsyncIterable<string>) => { for await (const delta of stream) seen.push(delta); };
    await take(intake.owner("telegram", "once", { onAttemptFailed: () => void seen.push("failed") }));
    expect(seen).toEqual(["junk", "failed", "ok"]);
    seen.length = 0;
    await expect(take(intake.owner("telegram", "always", { onAttemptFailed: () => void seen.push("failed") }))).rejects.toThrow("model call failed");
    expect(seen).toEqual(["junk", "failed", "junk", "failed"]);
  } finally {
    await db.close();
  }
});

test("abort stops the turn in flight and writes its agent_said with interrupted and the text so far", async () => {
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database);
    const intake = createIntake({
      journal,
      talk: async function* (input) {
        yield "part";
        await new Promise<void>((resolve) => input.signal.addEventListener("abort", () => resolve(), { once: true }));
      },
    });
    const answer = drain(intake.owner("telegram", "long"));
    await new Promise((resolve) => setTimeout(resolve, 5));
    await intake.abort("telegram");
    expect(await answer).toBe("part");
    const last = (await rows(db.database)).at(-1)!;
    expect([last.kind, JSON.parse(last.payload)]).toEqual(["agent_said", { reply_to: 1, full: "part", heard: "part", interrupted: true, mind: "brain" }]);
  } finally {
    await db.close();
  }
});

test("an owner turn aborted while it streams calls onCut once, after its interrupted agent_said row is written", async () => {
  // Purpose: onCut tells the caller its turn was cut, at both places intake writes the interrupted row —
  // when the stream ends on the abort and when it throws on it — so a retake can keep the reply unspoken.
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database);
    const endsOnAbort = async function* (input: TurnInput): AsyncIterable<string> {
      yield "part";
      await new Promise<void>((resolve) => input.signal.addEventListener("abort", () => resolve(), { once: true }));
    };
    const throwsOnAbort = async function* (input: TurnInput): AsyncIterable<string> {
      yield "bit";
      await new Promise<void>((resolve) => input.signal.addEventListener("abort", () => resolve(), { once: true }));
      throw new Error("aborted mid-flight");
    };
    let talk = endsOnAbort;
    const intake = createIntake({
      journal,
      talk: (input) => talk(input),
    });
    for (const [text, expected, repliesAtCut] of [["first", "part", [1]], ["second", "bit", [1, 3]]] as Array<[string, string, number[]]>) {
      if (text === "second") talk = throwsOnAbort;
      let agentRowsAtCut: Promise<number[]> | undefined;
      const answer = drain(intake.owner("telegram", text, {
        onCut: () => {
          // Fired after the interrupted row is written: reading the journal from the callback sees it.
          agentRowsAtCut = rows(db.database).then((all) => all.filter((row) => row.kind === "agent_said").map((row) => (JSON.parse(row.payload) as { reply_to: number }).reply_to));
        },
      }));
      await new Promise((resolve) => setTimeout(resolve, 5));
      await intake.abort("telegram");
      expect(await answer).toBe(expected);
      expect(await agentRowsAtCut).toEqual(repliesAtCut);
    }
    const written = (await rows(db.database)).map((row) => [row.kind, JSON.parse(row.payload) as Record<string, unknown>]);
    expect(written).toEqual([
      ["owner_said", { text: "first" }],
      ["agent_said", { reply_to: 1, full: "part", heard: "part", interrupted: true, mind: "brain" }],
      ["owner_said", { text: "second" }],
      ["agent_said", { reply_to: 3, full: "bit", heard: "bit", interrupted: true, mind: "brain" }],
    ]);
  } finally {
    await db.close();
  }
});

test("a turn that ends normally never calls onCut", async () => {
  // Purpose: only a stopped turn is a cut; a complete reply leaves the caller free to speak it.
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database);
    const intake = createIntake({
      journal,
      talk: async function* () { yield "done"; },
    });
    let cuts = 0;
    expect(await drain(intake.owner("telegram", "hello", { onCut: () => void (cuts += 1) }))).toBe("done");
    expect(cuts).toBe(0);
  } finally {
    await db.close();
  }
});

test("after close(), an owner turn aborted while it streams writes no agent_said row and calls no onCut", async () => {
  // Purpose: the shutdown stops the board's turn; that is not the owner's cut, so the sentence stays
  // unanswered in the journal for the next start's recovery (k-devrecover-1).
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database);
    const intake = createIntake({
      journal,
      talk: async function* (input) {
        yield "part";
        await new Promise<void>((resolve) => input.signal.addEventListener("abort", () => resolve(), { once: true }));
      },
    });
    intake.close();
    let cuts = 0;
    const answer = drain(intake.owner("device", "before the restart", { onCut: () => void (cuts += 1) }));
    await new Promise((resolve) => setTimeout(resolve, 5));
    await intake.abort("device");
    expect(await answer).toBe("part");
    expect(cuts).toBe(0);
    expect((await rows(db.database)).map((row) => row.kind)).toEqual(["owner_said"]);
  } finally {
    await db.close();
  }
});

test("a Telegram message is the owner's words the approval reviewer judges by, and its row keeps the channel tag", async () => {
  const db = await openDb(":memory:");
  try {
    clearOwnerWords();
    const journal = createJournal(db.database);
    const intake = createIntake({ journal, talk: async function* () { yield "on it"; } });
    const text = "[message_id 5]\nwrite the report to ~/Documents";
    await drain(intake.owner("telegram", text, { tag: TELEGRAM_TAG }));
    expect(JSON.parse((await rows(db.database))[0]!.payload)).toEqual({ text, tag: TELEGRAM_TAG });
    // The task the turn starts claims the words, as an old-path owner turn's task does.
    claimOwnerWords("t-1", "telegram");
    const sent: string[] = [];
    const reviewer = createReviewer({
      wireModel: (model: string) => model.slice(model.indexOf("/") + 1),
      endpoint: () => ({ baseUrl: "http://127.0.0.1:18080/v1/", apiKey: "fixture-key" }),
      models: ["magpie/fixture"],
      maxPerTask: 5,
      fetch: (async (_url: string, init: RequestInit) => {
        sent.push((JSON.parse(init.body as string) as { messages: { content: string }[] }).messages[1]!.content);
        return Response.json({ choices: [{ message: { content: JSON.stringify({ verdict: "allow", reason: "the owner asked" }) } }] });
      }) as unknown as typeof fetch,
    });
    const review = await reviewer(
      { class: "write", tool: "Write", path: "~/Documents/report.md" },
      { objective: "write the report", constraints: [], ownerWords: recentOwnerWords("t-1"), taskDirectory: "/work", allowedDomains: [] },
    );
    expect(review.reason).not.toBe("no owner words to judge it by");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("write the report to ~/Documents");
  } finally {
    clearOwnerWords();
    await db.close();
  }
});

/** Timers a test fires by hand: each has its delay, and a cleared one is gone. */
const fakeTimers = () => {
  const timers = new Map<number, { callback: () => void; ms: number }>();
  let next = 0;
  return {
    timers,
    setTimer: (callback: () => void, ms: number) => { next += 1; timers.set(next, { callback, ms }); return next; },
    clearTimer: (handle: unknown) => { timers.delete(handle as number); },
    fire: () => { const due = [...timers.values()]; timers.clear(); for (const timer of due) timer.callback(); },
  };
};

test("a brain segment on device waits while the agent or the owner speaks and takes the slot once, QUIET_TAIL_MS after both are silent (k-voicebusy-1, k-mind-1)", async () => {
  // Purpose: the brain starts at once, the voice rows of the busy table hold its speech until real quiet, a new report restarts the tail, and a row that comes meanwhile waits for the next brain turn.
  const db = await openDb(":memory:");
  try {
    const clock = fakeTimers();
    const woke: string[][] = [];
    const slots: string[][] = [];
    const intake = createIntake({
      journal: createJournal(db.database),
      talk: async function* () { yield "unused"; },
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    intake.wakeThrough({
      runWake: async (_conv, rowIds, _talk, hold) => {
        woke.push(rowIds);
        const slot = await hold();
        slots.push(rowIds);
        slot.release();
      },
      onOwnerIdle: async () => {},
    });
    intake.report("device", "agent", true);
    await intake.wake("device", ["r1"]);
    expect(woke).toEqual([["r1"]]);
    intake.report("device", "owner", true);
    intake.report("device", "agent", false);
    expect([slots, clock.timers.size]).toEqual([[], 0]);
    intake.report("device", "owner", false);
    expect([...clock.timers.values()].map((timer) => timer.ms)).toEqual([QUIET_TAIL_MS]);
    const first = [...clock.timers.keys()];
    // Inside the tail a new report restarts it.
    intake.report("device", "owner", true);
    expect(clock.timers.size).toBe(0);
    intake.report("device", "owner", false);
    expect([...clock.timers.keys()]).not.toEqual(first);
    await intake.wake("device", ["r2"]);
    expect([woke, slots]).toEqual([[["r1"]], []]);
    clock.fire();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect([woke, slots]).toEqual([[["r1"], ["r2"]], [["r1"], ["r2"]]]);
  } finally {
    await db.close();
  }
});

test("owner words on device cut the turn in flight and run after it; while only the agent speaks they start at once (k-voicebusy-1)", async () => {
  // Purpose: owner speech on voice while replying stops the reply, records it as interrupted and starts its own turn.
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database);
    const log: string[] = [];
    const intake = createIntake({
      journal,
      talk: async function* (input) {
        log.push(`start ${input.text}`);
        yield `part:${input.text}`;
        if (input.text === "long") await new Promise<void>((resolve) => input.signal.addEventListener("abort", () => resolve(), { once: true }));
        if (input.signal.aborted) return;
        await journal.add({ kind: "agent_said", conv: input.conv, payload: { reply_to: input.seq, full: `part:${input.text}`, heard: `part:${input.text}`, interrupted: false } });
      },
    });
    const seqs: number[] = [];
    const first = drain(intake.owner("device", "long"));
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = drain(intake.owner("device", "stop", { onSeq: (seq) => seqs.push(seq) }));
    expect(await Promise.all([first, second])).toEqual(["part:long", "part:stop"]);
    expect(log).toEqual(["start long", "start stop"]);
    expect(seqs).toEqual([2]);
    expect((await rows(db.database)).map((row) => [row.kind, JSON.parse(row.payload)])).toEqual([
      ["owner_said", { text: "long" }],
      ["owner_said", { text: "stop" }],
      ["agent_said", { reply_to: 1, full: "part:long", heard: "", interrupted: true, mind: "mouth" }],
      ["agent_said", { reply_to: 2, full: "part:stop", heard: "part:stop", interrupted: false }],
    ]);
    // No turn runs, only the agent's speech plays on, and the owner is still reported speaking.
    intake.report("device", "agent", true);
    intake.report("device", "owner", true);
    expect(await drain(intake.owner("device", "again"))).toBe("part:again");
    expect(log.at(-1)).toBe("start again");
  } finally {
    await db.close();
  }
});

test("owner stores optional replyTask on the owner_said payload when set (k-heldcmd-1)", async () => {
  // Purpose: prove OwnerOptions.replyTask is persisted on the owner_said row payload beside tag and omitted when unset.
  const db = await openDb(":memory:");
  try {
    const intake = createIntake({
      journal: createJournal(db.database),
      talk: async function* (input) {
        yield "ok";
        await createJournal(db.database).add({ kind: "agent_said", conv: input.conv, payload: { reply_to: input.seq, full: "ok", heard: "ok", interrupted: false } });
      },
    });
    await drain(intake.owner("telegram", "stop", { tag: "[telegram]", replyTask: "t-9" }));
    await drain(intake.owner("telegram", "plain"));
    const payloads = (await rows(db.database))
      .filter((row) => row.kind === "owner_said")
      .map((row) => JSON.parse(row.payload));
    expect(payloads).toEqual([
      { text: "stop", tag: "[telegram]", replyTask: "t-9" },
      { text: "plain" },
    ]);
  } finally {
    await db.close();
  }
});

/** Resolves when the signal aborts. */
const aborted = (signal: AbortSignal) => new Promise<void>((resolve) => {
  if (signal.aborted) resolve();
  signal.addEventListener("abort", () => resolve(), { once: true });
});

/**
 * A voice rig for the two minds (k-mind-1): the scripted turn tells a wake (`[wake]` text) from an
 * owner turn; the brain may wait at `brainGate` before its words; `runWake` speaks the brain's words
 * through the slot, and `speak` runs while it holds it; `think` records each think row.
 */
const voiceRig = (database: Awaited<ReturnType<typeof openDb>>["database"], script: {
  brainGate?: Promise<void>;
  oneMind?(): boolean;
  mouthReply?: (text: string) => string;
  mouthWaitsForCut?: (text: string) => boolean;
  speak?: (signal: AbortSignal) => Promise<void>;
  onThink?: (conv: Conv, seq: number) => Promise<void>;
  judge?: (conv: Conv, seq: number, text: string, signal: AbortSignal) => Promise<JudgeDecision>;
} = {}) => {
  const clock = fakeTimers();
  const inputs: TurnInput[] = [];
  const thinks: [Conv, number, string][] = [];
  const log: string[] = [];
  const intake = createIntake({
    oneMind: script.oneMind,
    journal: createJournal(database),
    talk: async function* (input) {
      inputs.push(input);
      if (input.text.startsWith("[wake]")) {
        log.push("brain thinks");
        await Promise.race([script.brainGate ?? Promise.resolve(), aborted(input.signal)]);
        if (input.signal.aborted) return;
        yield "brain words";
        return;
      }
      log.push(`mouth ${input.text}`);
      if (script.mouthWaitsForCut?.(input.text) === true) await aborted(input.signal);
      yield script.mouthReply?.(input.text) ?? `re:${input.text}`;
    },
    think: async (conv, seq, text) => {
      thinks.push([conv, seq, text]);
      await script.onThink?.(conv, seq);
    },
    ...(script.judge === undefined ? {} : { judge: script.judge }),
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    now: () => 7000,
  });
  intake.wakeThrough({
    runWake: async (_conv, rowIds, talk, hold) => {
      let said = "";
      for await (const delta of talk(100, `[wake] ${rowIds.join(",")}`, () => {})) said += delta;
      if (said === "") return;
      const slot = await hold();
      log.push(`brain speaks ${said}`);
      try {
        await script.speak?.(slot.controller!.signal);
      } finally {
        slot.release();
      }
    },
    onOwnerIdle: async () => {},
  });
  return { intake, inputs, thinks, log, clock };
};

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

for (const conv of ["device", "page", "telegram"] as const) {
  test(`oneMind gives a ${conv} owner message one brain turn, with no judge, think row or pending mouth speech (k-onemind-1)`, async () => {
    const db = await openDb(":memory:");
    try {
      let judged = 0;
      const rig = voiceRig(db.database, { oneMind: () => true, judge: async () => { judged += 1; return { woken: true }; } });
      expect(await drain(rig.intake.owner(conv, "owner words"))).toBe("re:owner words");
      expect(rig.inputs).toHaveLength(1);
      expect(rig.inputs[0]!.mouth).toBeUndefined();
      expect(judged).toBe(0);
      expect(rig.thinks).toEqual([]);
      // No channel speech report follows the reply: a mouth-pending hold would block this wake.
      await rig.intake.wake(conv, ["r1"]);
      expect(rig.log.at(-1)).toBe("brain speaks brain words");
    } finally {
      await db.close();
    }
  });
}

test("an owner's oneMind choice survives a retry and a switch change before the reply ends (k-onemind-1)", async () => {
  const db = await openDb(":memory:");
  try {
    let enabled = true;
    let judged = 0;
    let thinks = 0;
    const inputs: TurnInput[] = [];
    const intake = createIntake({
      journal: createJournal(db.database), oneMind: () => enabled,
      judge: async () => { judged += 1; return { woken: true }; },
      think: async () => { thinks += 1; },
      talk: async function* (input) {
        inputs.push(input);
        enabled = false;
        if (inputs.length === 1) throw new Error("scripted first attempt failure");
        yield "reply";
      },
    });
    expect(await drain(intake.owner("device", "owner words"))).toBe("reply");
    expect(inputs.map((input) => input.mouth)).toEqual([undefined, undefined]);
    expect(judged).toBe(0);
    expect(thinks).toBe(0);
  } finally {
    await db.close();
  }
});

test("a oneMind device wake waits for quiet, holds the conversation with its controller, and owner words abort it (k-onemind-1)", async () => {
  const db = await openDb(":memory:");
  try {
    const clock = fakeTimers();
    const started = gate();
    const ended = gate();
    const inputs: TurnInput[] = [];
    const woke: string[][] = [];
    let controller: AbortController | undefined;
    const intake = createIntake({
      journal: createJournal(db.database), oneMind: () => true,
      setTimer: clock.setTimer, clearTimer: clock.clearTimer,
      talk: async function* (input) {
        inputs.push(input);
        if (input.text === "wake") {
          started.open();
          await aborted(input.signal);
          return;
        }
        yield "owner reply";
      },
    });
    intake.wakeThrough({
      runWake: async (_conv, rowIds, talk, hold) => {
        woke.push(rowIds);
        const slot = await hold();
        controller = slot.controller;
        try { await drain(talk(100, "wake", () => {})); }
        finally { slot.release(); ended.open(); }
      },
      onOwnerIdle: async () => {},
    });
    intake.report("device", "owner", true);
    await intake.wake("device", ["r1"]);
    expect(woke).toEqual([]);
    intake.report("device", "owner", false);
    expect([...clock.timers.values()].map((timer) => timer.ms)).toEqual([QUIET_TAIL_MS]);
    expect(woke).toEqual([]);
    clock.fire();
    await started.opened;
    expect(woke).toEqual([["r1"]]);
    expect(controller).toBeInstanceOf(AbortController);
    expect(controller!.signal).toBe(inputs[0]!.signal);
    expect(controller!.signal.aborted).toBe(false);
    expect(await drain(intake.owner("device", "interrupt"))).toBe("owner reply");
    await ended.opened;
    expect(controller!.signal.aborted).toBe(true);
    expect(inputs.map((input) => [input.text, input.mouth])).toEqual([["wake", undefined], ["interrupt", undefined]]);
  } finally {
    await db.close();
  }
});

test("an owner message while a wake turn thinks starts its mouth turn at once", async () => {
  // Purpose (k-mind-1 item b, c): the brain's thinking holds no tail, so the owner's words wait for nothing.
  const db = await openDb(":memory:");
  try {
    const brain = gate();
    const rig = voiceRig(db.database, { brainGate: brain.opened });
    await rig.intake.wake("device", ["r1"]);
    expect(await drain(rig.intake.owner("device", "hi"))).toBe("re:hi");
    expect(rig.log).toEqual(["brain thinks", "mouth hi"]);
    brain.open();
  } finally {
    await db.close();
  }
});

test("the mouth's input carries the start of the running wake turn", async () => {
  // Purpose (k-mind-1 item e): a mouth turn with no brain running carries an empty mouth, one beside a thinking brain carries its start.
  const db = await openDb(":memory:");
  try {
    const brain = gate();
    const rig = voiceRig(db.database, { brainGate: brain.opened });
    await drain(rig.intake.owner("device", "before"));
    await rig.intake.wake("device", ["r1"]);
    await drain(rig.intake.owner("device", "during"));
    expect(rig.inputs.filter((input) => !input.text.startsWith("[wake]")).map((input) => [input.text, input.mouth])).toEqual([
      ["before", { woken: true }],
      ["during", { woken: true, thinkingSince: 7000 }],
    ]);
    brain.open();
  } finally {
    await db.close();
  }
});

test("the owner's stream ends when the mouth's text ends, while the brain turn still runs", async () => {
  // Purpose (k-mind-1 B1): the think row wakes the brain from the owner's `finally`, and the owner's stream does not wait for that turn.
  const db = await openDb(":memory:");
  try {
    const brain = gate();
    const rig: ReturnType<typeof voiceRig> = voiceRig(db.database, { brainGate: brain.opened, onThink: (conv, seq) => rig.intake.wake(conv, [`think-${seq}`]) });
    expect(await drain(rig.intake.owner("device", "hi"))).toBe("re:hi");
    expect(rig.log).toEqual(["mouth hi", "brain thinks"]);
    brain.open();
  } finally {
    await db.close();
  }
});

test("a brain segment waits while the owner's turn replies and is sent after it", async () => {
  // Purpose (k-mind-1 item c): an owner message always goes first; a mouth that says nothing leaves no speech pending (item g has its own test).
  const db = await openDb(":memory:");
  try {
    const rig = voiceRig(db.database, { mouthReply: () => "[SILENT]" });
    // The owner's turn holds the conversation, then the brain's words are ready.
    const first = rig.intake.owner("device", "first")[Symbol.asyncIterator]();
    await first.next();
    await rig.intake.wake("device", ["r1"]);
    await tick();
    expect(rig.log).toEqual(["mouth first", "brain thinks"]);
    expect((await first.next()).done).toBe(true);
    await tick();
    expect(rig.log).toEqual(["mouth first", "brain thinks", "brain speaks brain words"]);
  } finally {
    await db.close();
  }
});

test("a brain segment waits after the mouth's text ends until the channel reports the agent silent", async () => {
  // Purpose (k-mind-1 item g): the gap between the mouth's text and its speech is held, so two speeches never overlap.
  const db = await openDb(":memory:");
  try {
    const brain = gate();
    const rig = voiceRig(db.database, { brainGate: brain.opened });
    await rig.intake.wake("device", ["r1"]);
    expect(await drain(rig.intake.owner("device", "hi"))).toBe("re:hi");
    brain.open();
    await tick();
    expect(rig.log).toEqual(["brain thinks", "mouth hi"]);
    rig.intake.report("device", "agent", true);
    await tick();
    expect(rig.log).toHaveLength(2);
    rig.intake.report("device", "agent", false);
    await tick();
    // The quiet tail still holds it; then the slot is free.
    expect(rig.log).toHaveLength(2);
    rig.clock.fire();
    await tick();
    expect(rig.log).toEqual(["brain thinks", "mouth hi", "brain speaks brain words"]);
  } finally {
    await db.close();
  }
});

test("owner words cut a brain turn that speaks, and do not stop one that thinks", async () => {
  // Purpose (k-mind-1 item d): the brain's controller is in `running` only while it holds the slot.
  const db = await openDb(":memory:");
  try {
    const brain = gate();
    const rig = voiceRig(db.database, { brainGate: brain.opened, mouthReply: () => "[SILENT]", speak: aborted });
    await rig.intake.wake("device", ["r1"]);
    await drain(rig.intake.owner("device", "while it thinks"));
    const wake = rig.inputs[0]!;
    expect(wake.signal.aborted).toBe(false);
    brain.open();
    await tick();
    expect(rig.log.at(-1)).toBe("brain speaks brain words");
    expect(await drain(rig.intake.owner("device", "while it speaks"))).toBe("[SILENT]");
    expect(wake.signal.aborted).toBe(true);
    expect(rig.log.at(-1)).toBe("mouth while it speaks");
  } finally {
    await db.close();
  }
});

test("every owner turn on voice enqueues one think row, also when a second message came during it; a stopping host enqueues none", async () => {
  // Purpose (k-mind-1 item a): the think row is written outside the tail test, so a message another one followed still reaches the brain.
  const db = await openDb(":memory:");
  try {
    const rig = voiceRig(db.database, { mouthWaitsForCut: (text) => text === "first" });
    const first = drain(rig.intake.owner("device", "first"));
    await tick();
    const second = drain(rig.intake.owner("device", "second"));
    await Promise.all([first, second]);
    expect(rig.thinks).toEqual([["device", 1, "first"], ["device", 2, "second"]]);
    rig.intake.close();
    await drain(rig.intake.owner("device", "at shutdown"));
    expect(rig.thinks).toHaveLength(2);
  } finally {
    await db.close();
  }
});

test("a telegram owner turn is a brain turn with its tools and enqueues no think row", async () => {
  // Purpose (k-mind-1 item f, owner: "同意，嘴巴只给语音，Telegram 不要"): intake gives a telegram turn no mouth and the brain no think row.
  const db = await openDb(":memory:");
  try {
    const rig = voiceRig(db.database);
    expect(await drain(rig.intake.owner("telegram", "hi"))).toBe("re:hi");
    expect(rig.inputs.map((input) => input.mouth)).toEqual([undefined]);
    expect(rig.thinks).toEqual([]);
  } finally {
    await db.close();
  }
});

test("a message the brain is not woken for writes no think row, and the mouth's input says so", async () => {
  // Purpose (k-jev-1 item 4): the judge's false is the mouth's `woken: false` and no think row; its true keeps both as before.
  const db = await openDb(":memory:");
  try {
    const rig = voiceRig(db.database, { judge: async (_conv, _seq, text) => ({ woken: text !== "hi" }) });
    expect(await drain(rig.intake.owner("device", "hi"))).toBe("re:hi");
    expect(await drain(rig.intake.owner("device", "weather?"))).toBe("re:weather?");
    expect(rig.inputs.map((input) => [input.text, input.mouth?.woken])).toEqual([["hi", false], ["weather?", true]]);
    expect(typeof rig.inputs[0]!.mouth?.handOff).toBe("function");
    expect(rig.inputs[1]!.mouth?.handOff).toBeUndefined();
    expect(rig.thinks).toEqual([["device", 2, "weather?"]]);
  } finally {
    await db.close();
  }
});

test("the judge gets the conversation, the row's seq, the words and the turn's signal; a telegram turn calls no judge", async () => {
  // Purpose (k-jev-1 item 4, owner: "同意，嘴巴只给语音，Telegram 不要"): the judge runs on `device` and `page` only, after the owner_said row is written.
  const db = await openDb(":memory:");
  try {
    const calls: [Conv, number, string, boolean][] = [];
    const rig = voiceRig(db.database, { judge: async (conv, seq, text, signal) => { calls.push([conv, seq, text, signal.aborted]); return { woken: false }; } });
    await drain(rig.intake.owner("telegram", "phone"));
    await drain(rig.intake.owner("device", "board"));
    await drain(rig.intake.owner("page", "page words"));
    expect(calls).toEqual([["device", 2, "board", false], ["page", 3, "page words", false]]);
    expect(rig.inputs.filter((input) => input.conv === "telegram").map((input) => input.mouth)).toEqual([undefined]);
  } finally {
    await db.close();
  }
});

test("an abort during the judge starts no mouth turn and writes no think row, also when the owner's next words cut it", async () => {
  // Purpose (k-jev-1 item 4, the architect's review): a cut during the judge's wait ends the attempt with no text; the judge answering true after the abort wakes nobody.
  const db = await openDb(":memory:");
  try {
    const rig = voiceRig(db.database, { judge: async (_conv, _seq, text, signal) => { if (text === "stuck") { await aborted(signal); return { woken: true }; } return { woken: false }; } });
    const first = drain(rig.intake.owner("device", "stuck"));
    await tick();
    await rig.intake.abort("device");
    expect(await first).toBe("");
    expect(rig.inputs).toEqual([]);
    expect(rig.thinks).toEqual([]);
    const cutRow = (await rows(db.database)).filter((row) => row.kind === "agent_said").map((row) => JSON.parse(row.payload) as Record<string, unknown>);
    expect(cutRow).toEqual([{ reply_to: 1, full: "", heard: "", interrupted: true, mind: "mouth" }]);
    // The owner speaks over a judge that waits: the first message is cut, the second runs its own judge and mouth.
    const stuck = drain(rig.intake.owner("device", "stuck"));
    await tick();
    const next = drain(rig.intake.owner("device", "next"));
    expect(await stuck).toBe("");
    expect(await next).toBe("re:next");
    expect(rig.log).toEqual(["mouth next"]);
    expect(rig.thinks).toEqual([]);
  } finally {
    await db.close();
  }
});

test("the mouth hand-off writes exactly one think row at the reply's end and delivery carries its note (k-handoff-1)", async () => {
  for (const scenario of [{ judged: false, hand: true }, { judged: false, hand: false }, { judged: true, hand: false }, { judged: undefined, hand: false }]) {
    const db = await openDb(":memory:");
    try {
      const journal = createJournal(db.database);
      const quiet = { start: "22:00", end: "08:00", timeZone: "UTC" };
      const notifier = createNotifier({ database: db.database, quiet, now: () => 0 });
      let offered = false;
      const intake = createIntake({
        journal,
        ...(scenario.judged === undefined ? {} : { judge: async () => ({ woken: scenario.judged === true }) }),
        talk: async function* (input) {
          const handOff = input.mouth?.handOff;
          offered = handOff !== undefined;
          if (scenario.hand && handOff !== undefined) {
            const result = await handOffTools(handOff).run({ type: "toolCall", id: "h1", name: "hand_to_brain", arguments: { note: "check state" } }, 1);
            expect(result.receipt).toBe("accepted");
          }
          yield "reply";
          // The callback changes only the flag; no row is enqueued while the mouth still replies.
          expect(await notifier.list()).toHaveLength(0);
          await journal.add({ kind: "agent_said", conv: input.conv, payload: { reply_to: input.seq, full: "reply", heard: "reply", mind: "mouth", ...(scenario.hand ? { handed: true, note: "check state" } : {}) } });
        },
        think: async (conv, seq, text) => {
          expect((await rows(db.database)).at(-1)!.kind).toBe("agent_said");
          await notifier.enqueue({ id: `think-${seq}`, taskId: `think:${seq}`, revision: 0, kind: "think", priority: 2, conv, text });
        },
      });
      expect(await drain(intake.owner("device", "owner words"))).toBe("reply");
      expect(offered).toBe(scenario.judged === false);
      const notifications = await notifier.list();
      expect(notifications).toHaveLength(scenario.hand || scenario.judged !== false ? 1 : 0);
      if (scenario.hand) {
        const delivery = createDelivery({
          database: db.database, notifier, journal, wake: async () => {},
          ports: { telegram: { send: async () => ({ ok: true }) }, device: { send: async () => ({ ok: true }) } },
          quiet: () => quiet, nightFacts: async (row) => ({ kind: row.kind }), now: () => 0, onStage: () => {},
        });
        let brainInput = "";
        await delivery.runWake("device", [notifications[0]!.id], async function* (_seq, text) { brainInput = text; }, async () => ({ release: () => {} }));
        expect(brainInput).toContain("Your mouth handed these words to you with this note:\ncheck state");
      }
    } finally {
      await db.close();
    }
  }
});

test("a cut before hand-off preserves the judge's wake; after hand-off both cut paths keep handed and note (k-handoff-1)", async () => {
  for (const { judged, hand } of [{ judged: false, hand: false }, { judged: false, hand: true }, { judged: true, hand: false }]) {
    for (const throws of [false, true]) {
      const db = await openDb(":memory:");
      try {
        const started = gate();
        const thinks: number[] = [];
        const intake = createIntake({
          journal: createJournal(db.database), judge: async () => ({ woken: judged }),
          think: async (_conv, seq) => { thinks.push(seq); },
          talk: async function* (input) {
            expect(typeof input.mouth?.handOff).toBe(judged ? "undefined" : "function");
            if (hand) input.mouth?.handOff?.("check state");
            yield "part";
            const cut = aborted(input.signal);
            started.open();
            await cut;
            if (throws) throw new Error("aborted");
          },
        });
        const answer = drain(intake.owner("page", "owner words"));
        await started.opened;
        await intake.abort("page");
        expect(await answer).toBe("part");
        expect(thinks).toEqual(hand || judged ? [1] : []);
        const written = await rows(db.database);
        expect(JSON.parse(written.at(-1)!.payload)).toEqual({
          reply_to: 1, full: "part", heard: "", interrupted: true, mind: "mouth",
          ...(hand ? { handed: true, note: "check state" } : {}),
        });
      } finally {
        await db.close();
      }
    }
  }
});

for (const outcome of ["retry", "cut", "retry-cut"] as const) {
  test(`a silent hand-off keeps its note and one think row through ${outcome} (k-handoff-1)`, async () => {
    // Purpose: run the real intake/controller seam through a provider failure or abort before speech; no model is called.
    const db = await openDb(":memory:");
    const home = mkdtempSync(join(tmpdir(), "ha-handoff-"));
    try {
      const journal = createJournal(db.database);
      const notifier = createNotifier({ database: db.database, quiet: { start: "22:00", end: "08:00", timeZone: "UTC" }, now: () => 0 });
      const faux = fauxProvider();
      const models = createModels();
      models.setProvider(faux.provider);
      const model = faux.getModel();
      const ready = gate();
      const cut = outcome !== "retry";
      const retry = outcome !== "cut";
      const note = "check the current state";
      // pi-ai/providers/faux.ts emits error events for error/aborted messages and honors the request signal.
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall("hand_to_brain", { note })], { stopReason: "toolUse" }),
        ...(retry ? [fauxAssistantMessage([], { stopReason: "error", errorMessage: "round 2 failed" })] : []),
        async (_context, options) => {
          if (cut) {
            ready.open();
            await aborted(options!.signal!);
          }
          return fauxAssistantMessage("reply");
        },
      ]);
      const offered: (string[] | undefined)[] = [];
      const prompts: string[] = [];
      const controller = createController({
        context: { label: (conv: string) => conv,
          journal, system: () => "SYSTEM", threads: () => [], tasksLine: async () => undefined,
          deferredLine: async () => undefined, timeZone: "UTC", now: () => 0,
        },
        tools: { forTurn: async () => { throw new Error("mouth cannot get brain tools"); } },
        journal, controller: () => ({ provider: model.provider, model: model.id, thinking: "off" }),
        models: {
          getModel: (provider, id) => models.getModel(provider, id),
          streamSimple: (given, context, options) => {
            // pi's agent loop declares the tools in the transcript, not in `context.tools` (k-agentloop-1).
            const names = getCurrentTools(context.messages).map((tool) => tool.name);
            offered.push(names.length === 0 ? undefined : names);
            prompts.push(JSON.stringify(context.messages));
            return models.streamSimple(given, context, options);
          },
        },
        promptDir: home, now: () => 0, onStage: () => {},
      });
      const inputs: TurnInput[] = [];
      let judged = 0;
      let thinks = 0;
      const intake = createIntake({
        journal, judge: async () => { judged += 1; return { woken: false }; },
        talk: (input) => { inputs.push(input); return controller.talk(input); },
        think: async (conv, seq, text) => {
          thinks += 1;
          expect((await rows(db.database)).at(-1)!.kind).toBe("agent_said");
          await notifier.enqueue({ id: `think-${seq}`, taskId: `think:${seq}`, revision: 0, kind: "think", priority: 2, conv, text });
        },
      });
      const answer = drain(intake.owner("device", "owner words"));
      if (cut) {
        await ready.opened;
        expect(await notifier.list()).toHaveLength(0);
        await intake.abort("device");
      }
      expect(await answer).toBe(cut ? "" : "reply");
      expect(judged).toBe(1);
      // k-cachewindow-1: the mouth's rounds after the accepted hand-off still declare the tool.
      expect(offered).toEqual(retry ? [["hand_to_brain"], ["hand_to_brain"], ["hand_to_brain"]] : [["hand_to_brain"], ["hand_to_brain"]]);
      if (retry) {
        expect(inputs[1]!.mouth).toEqual({ woken: true, handed: { note } });
        expect(prompts[2]).toContain(MOUTH_LINE);
      }
      const written = await rows(db.database);
      expect(written.map((row) => row.kind)).toEqual(retry ? ["owner_said", "turn_failed", "agent_said"] : ["owner_said", "agent_said"]);
      expect(JSON.parse(written.at(-1)!.payload)).toEqual({
        reply_to: 1, full: cut ? "" : "reply", heard: cut ? "" : "reply", interrupted: cut, mind: "mouth", handed: true, note,
      });
      expect(thinks).toBe(1);
      expect((await notifier.list()).map((row) => [row.kind, row.taskId])).toEqual([["think", "think:1"]]);
    } finally {
      rmSync(home, { recursive: true, force: true });
      await db.close();
    }
  });
}

test("the judge runs once on the first attempt: a failed turn runs again with the same woken", async () => {
  // Purpose (k-jev-1 item 4): the retry of a failed mouth turn neither asks the judge again nor wakes the brain it left asleep.
  const db = await openDb(":memory:");
  try {
    let judged = 0;
    const woken: (boolean | undefined)[] = [];
    let failed = false;
    const intake = createIntake({
      journal: createJournal(db.database),
      talk: async function* (input) {
        woken.push(input.mouth?.woken);
        if (!failed) { failed = true; throw new Error("model call failed"); }
        yield "ok";
      },
      judge: async () => { judged += 1; return { woken: false }; },
    });
    expect(await drain(intake.owner("device", "hi"))).toBe("ok");
    expect(judged).toBe(1);
    expect(woken).toEqual([false, false]);
  } finally {
    await db.close();
  }
});

test("to: [a, butler] runs two turns in that order with those identities, calls onSpeaker before each and keeps to in the row; an abort during a's turn ends the sequence with one interrupted row of a (k-bot-1)", async () => {
  // Purpose: prove the members the owner picked answer one at a time in the order picked, each turn under its identity, and a cut stops the rest.
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database);
    const identities: (string | undefined)[] = [];
    const intake = createIntake({
      journal,
      isMember: (_conv, name) => name === "a",
      talk: async function* (input) {
        identities.push(input.identity);
        yield `${input.identity ?? "butler"} says`;
      },
    });
    const speakers: string[] = [];
    const conv = "thread:法语" as const;
    expect(await drain(intake.owner(conv, "早", { to: ["a", "butler"], onSpeaker: (name) => void speakers.push(name) }))).toBe("a saysbutler says");
    expect(identities).toEqual(["a", undefined]);
    expect(speakers).toEqual(["a", "butler"]);
    const [said] = await rows(db.database);
    expect(JSON.parse(said!.payload)).toEqual({ text: "早", to: ["a", "butler"] });

    // Through the real controller turn (a faux provider, no model called): each completed turn's row names its speaker.
    const home = mkdtempSync(join(tmpdir(), "ha-bot-rows-"));
    try {
      const faux = fauxProvider();
      const models = createModels();
      models.setProvider(faux.provider);
      const model = faux.getModel();
      faux.setResponses([fauxAssistantMessage("salut"), fauxAssistantMessage("bonjour")]);
      const controller = createController({
        context: { label: (conv: string) => conv, journal, system: () => "SYSTEM", threads: () => [], tasksLine: async () => undefined, deferredLine: async () => undefined, timeZone: "UTC", now: () => 0 },
        tools: { forTurn: async () => ({ offered: () => [], run: async () => ({ content: [], isError: false }) }) },
        journal, controller: () => ({ provider: model.provider, model: model.id, thinking: "off" }),
        models: { getModel: (provider, id) => models.getModel(provider, id), streamSimple: (given, context, options) => models.streamSimple(given, context, options) },
        promptDir: home, now: () => 0, onStage: () => {},
      });
      const real = createIntake({ journal, isMember: (_conv, name) => name === "a", talk: controller.talk });
      expect(await drain(real.owner(conv, "问", { to: ["a", "butler"] }))).toBe("salutbonjour");
      const replies = (await rows(db.database)).filter((row) => row.kind === "agent_said").map((row) => JSON.parse(row.payload) as { full: string; speaker?: string });
      expect(replies.map((row) => [row.full, row.speaker])).toEqual([["salut", "a"], ["bonjour", undefined]]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }

    // A cut during a's turn: its interrupted row names a, and the butler gets no turn.
    identities.length = 0;
    const cutting = createIntake({
      journal,
      isMember: (_conv, name) => name === "a",
      talk: async function* (input) {
        identities.push(input.identity);
        yield "par";
        await new Promise<void>((resolve) => input.signal.addEventListener("abort", () => resolve(), { once: true }));
      },
    });
    let cuts = 0;
    const answer = drain(cutting.owner(conv, "再说", { to: ["a", "butler"], onCut: () => void (cuts += 1) }));
    await new Promise((resolve) => setTimeout(resolve, 5));
    await cutting.abort(conv);
    expect(await answer).toBe("par");
    expect(identities).toEqual(["a"]);
    expect(cuts).toBe(1);
    const written = await rows(db.database);
    const second = written.filter((row) => row.kind === "owner_said").at(-1)!.seq;
    const agent = written.filter((row) => row.kind === "agent_said" && row.seq > second).map((row) => JSON.parse(row.payload) as Record<string, unknown>);
    expect(agent).toEqual([{ reply_to: second, full: "par", heard: "par", interrupted: true, mind: "brain", speaker: "a" }]);
  } finally {
    await db.close();
  }
});

test("a picked bot that is not a member gets no turn and one bot_missing stage, and when every name was missing the butler answers once (k-bot-1)", async () => {
  // Purpose: prove a bot that is not a member of the thread when its turn would start is skipped with a stage line, and the words never go unanswered.
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database);
    const identities: (string | undefined)[] = [];
    const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
    const intake = createIntake({
      journal,
      isMember: (_conv, name) => name === "a",
      talk: async function* (input) {
        identities.push(input.identity);
        yield "ok";
      },
      onStage: (stage, fields) => void stages.push({ stage, fields }),
    });
    const conv = "thread:法语" as const;
    await drain(intake.owner(conv, "一", { to: ["gone", "a"] }));
    expect(stages).toEqual([{ stage: "bot_missing", fields: { conv, bot: "gone" } }]);
    expect(identities).toEqual(["a"]);
    stages.length = 0;
    identities.length = 0;
    const speakers: string[] = [];
    await drain(intake.owner(conv, "二", { to: ["gone"], onSpeaker: (name) => void speakers.push(name) }));
    expect(stages).toEqual([{ stage: "bot_missing", fields: { conv, bot: "gone" } }]);
    expect(identities).toEqual([undefined]);
    expect(speakers).toEqual(["butler"]);
  } finally {
    await db.close();
  }
});

test("a bot the butler's turn removed from the thread's members gets no turn and no row, only one bot_missing stage (k-bot-1)", async () => {
  // Purpose: prove membership is checked right before each bot's turn, so an earlier turn of the same sequence that edits members: is obeyed.
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database);
    const members = new Set(["a"]);
    const identities: (string | undefined)[] = [];
    const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
    const conv = "thread:法语" as const;
    const intake = createIntake({
      journal,
      isMember: (_conv, name) => members.has(name),
      talk: async function* (input) {
        identities.push(input.identity);
        // The butler's turn edits the thread's members: line, as a memory_edit would.
        if (input.identity === undefined) members.delete("a");
        yield "ok";
        await journal.add({ kind: "agent_said", conv: input.conv, payload: { reply_to: input.seq, full: "ok", heard: "ok", interrupted: false, mind: "brain", ...(input.identity === undefined ? {} : { speaker: input.identity }) } });
      },
      onStage: (stage, fields) => void stages.push({ stage, fields }),
    });
    await drain(intake.owner(conv, "一", { to: ["butler", "a"] }));
    expect(identities).toEqual([undefined]);
    expect(stages).toEqual([{ stage: "bot_missing", fields: { conv, bot: "a" } }]);
    const speakers = (await rows(db.database)).filter((row) => row.kind === "agent_said").map((row) => (JSON.parse(row.payload) as { speaker?: string }).speaker);
    expect(speakers).toEqual([undefined]);
  } finally {
    await db.close();
  }
});

test("on telegram a to: [a] is ignored: one butler turn and no to in the owner_said row (k-bot-1)", async () => {
  // Purpose: prove the butler alone has the conversations that are not threads, whatever the caller picks.
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database);
    const identities: (string | undefined)[] = [];
    const speakers: string[] = [];
    const intake = createIntake({
      journal,
      isMember: () => true,
      talk: async function* (input) {
        identities.push(input.identity);
        yield "ok";
      },
    });
    await drain(intake.owner("telegram", "hi", { to: ["a"], onSpeaker: (name) => void speakers.push(name) }));
    expect(identities).toEqual([undefined]);
    expect(speakers).toEqual(["butler"]);
    const [said] = await rows(db.database);
    expect(JSON.parse(said!.payload)).toEqual({ text: "hi" });
  } finally {
    await db.close();
  }
});

test("a pick removed while its message waited is written as member_unavailable, read by the page, and kept from the model's history (evo-0a)", async () => {
  // Purpose: the owner sees who got nothing, and the butler answers in their place (k-bot-1) without reading the row.
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database);
    const conv = "thread:id:1" as const;
    const first = gate();
    const members = new Set(["a"]);
    const intake = createIntake({ journal, talk: scriptedTalk(journal, new Map([["一", first.opened]]), []), isMember: (_conv, name) => members.has(name) });
    const speakers: string[] = [];
    const answers = [drain(intake.owner(conv, "一")), drain(intake.owner(conv, "二", { to: ["a"], onSpeaker: (name) => void speakers.push(name) }))];
    await tick();
    members.delete("a");
    first.open();
    await Promise.all(answers);
    expect(speakers).toEqual(["butler"]);
    const all = await rows(db.database);
    const said = all.filter((row) => row.kind === "owner_said")[1]!;
    const unavailable = all.filter((row) => row.kind === "member_unavailable");
    expect(unavailable.map((row) => JSON.parse(row.payload))).toEqual([{ text: "a", replyTo: said.seq, names: ["a"], reason: "not_member", fallbackButler: true }]);
    // It stands above the butler's reply.
    expect(unavailable[0]!.seq).toBeLessThan(all.filter((row) => row.kind === "agent_said").at(-1)!.seq);
    expect((await journal.history(conv, 12000)).map((row) => row.kind)).not.toContain("member_unavailable");
    expect((await journal.lines(conv, {}, 12000)).rows.map((row) => row.kind)).not.toContain("member_unavailable");
    expect((await journal.others("telegram", 10, 100)).map((row) => row.kind)).not.toContain("member_unavailable");
    const page = await journal.lines(conv, {}, 12000, PAGE_LINE_KINDS);
    expect(page.rows.find((row) => row.kind === "member_unavailable")?.unavailable).toEqual({ replyTo: said.seq, names: ["a"], reason: "not_member", fallbackButler: true });
  } finally {
    await db.close();
  }
});

test("a missing pick beside a member that answers is written with no butler fallback, before that member's turn or after the last (evo-0a)", async () => {
  // Purpose: the row is there even when the other turn fails, and a trailing missing name is not lost.
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database);
    const conv = "thread:id:1" as const;
    const intake = createIntake({ journal, talk: scriptedTalk(journal, new Map(), []), isMember: (_conv, name) => name === "b" });
    const speakers: string[] = [];
    await drain(intake.owner(conv, "一", { to: ["gone", "b", "late"], onSpeaker: (name) => void speakers.push(name) }));
    expect(speakers).toEqual(["b"]);
    const all = await rows(db.database);
    expect(all.map((row) => row.kind)).toEqual(["owner_said", "member_unavailable", "agent_said", "member_unavailable"]);
    expect(all.filter((row) => row.kind === "member_unavailable").map((row) => JSON.parse(row.payload))).toEqual([
      { text: "gone", replyTo: all[0]!.seq, names: ["gone"], reason: "not_member", fallbackButler: false },
      { text: "late", replyTo: all[0]!.seq, names: ["late"], reason: "not_member", fallbackButler: false },
    ]);
  } finally {
    await db.close();
  }
});

test("isBusy is false for an idle conversation and true while its turn is in flight (k-compactplanb-1)", async () => {
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database);
    const held = gate();
    const intake = createIntake({ journal, talk: scriptedTalk(journal, new Map([["m1", held.opened]]), []) });
    expect(intake.isBusy("telegram")).toBe(false);
    const answer = drain(intake.owner("telegram", "m1"));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(intake.isBusy("telegram")).toBe(true);
    expect(intake.isBusy("chat")).toBe(false);
    held.open();
    expect(await answer).toBe("re:m1");
    expect(intake.isBusy("telegram")).toBe(false);
  } finally {
    await db.close();
  }
});

test("onOwnerInput fires synchronously when an owner message reaches intake, before any row is written (d-compact-isolation-1)", async () => {
  const db = await openDb(":memory:");
  try {
    const journal = createJournal(db.database);
    const seen: { conv: Conv; rowsAtCall: number }[] = [];
    let written = 0;
    const intake = createIntake({
      journal: { add: async (row) => { written += 1; return journal.add(row); } },
      talk: async function* () { yield "ok"; },
      onOwnerInput: (conv) => { seen.push({ conv, rowsAtCall: written }); },
    });
    const stream = intake.owner("telegram", "back again")[Symbol.asyncIterator]();
    const first = stream.next();
    expect(seen).toEqual([{ conv: "telegram", rowsAtCall: 0 }]);
    expect((await first).value).toBe("ok");
    while (!(await stream.next()).done) { /* drain */ }
    expect(seen).toHaveLength(1);
  } finally {
    await db.close();
  }
});
