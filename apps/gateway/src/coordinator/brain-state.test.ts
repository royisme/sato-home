// Purpose: with the real delivery and the real intake, the mouth is never told that words its brain works on, or has answered, wait or are worked on, nor shown words of it that still wait to be spoken, and a failed brain turn still runs again as before (k-mouthroute-1); after a cut both minds read what the owner did not hear (k-cutwork-1); an answer is not spoken when a newer message of the owner waits for the brain, and every other answer is (k-oldanswer-1).
import { expect, test } from "bun:test";
import { BRAIN_LINE, buildContext, VOICE_LINE, type TurnContext } from "../controller/context";
import type { BrainState } from "../controller/mouth-view";
import { openDb } from "../db/open";
import { nightFacts } from "../reach/night-send";
import { createNotifier } from "../reach/notify";
import { createDelivery, type DeliveryPort } from "./delivery";
import { twoMinds, unspokenYet } from "./heard";
import { createIntake, type IntakeDeps } from "./intake";
import { createJournal } from "./journal";

const QUIET = { start: "22:00", end: "08:00", timeZone: "UTC" };
const AT = Date.parse("2026-11-13T14:05:00Z");

const gate = () => {
  let open = () => {};
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { open, opened };
};

const until = async (predicate: () => boolean) => {
  for (let index = 0; index < 200; index += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("the scripted turn did not come");
};

/** Long enough for every `take()` that nobody awaits to reach intake. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

/**
 * The device conversation as `wiring/` builds it: a think row is enqueued and `take()` runs unawaited, and the end of an
 * owner turn takes again. The mouth marks words that start with "ask" for the brain, answers words that start with "fast" itself and is
 * silent on the rest; what it says of the first two is `mouth`, nothing by default; `brain`
 * scripts each brain turn by its number, from 1, and its whole text is written `unspoken` when it ends, as `controller/turn.ts`
 * does; `oneMind` is the live switch; a second rig over the `db` of the first is the gateway after a restart. `views` is what each mouth turn reads of the real journal, `brainViews` what each brain turn does.
 */
const rig = async (script: { brain(turn: number, segmentEnd: () => void, signal: AbortSignal): AsyncIterable<string>; mouth?: string; send?: DeliveryPort["send"]; oneMind?(): boolean; judge?: IntakeDeps["judge"] }, from?: Awaited<ReturnType<typeof openDb>>) => {
  const db = from ?? await openDb(":memory:");
  const journal = createJournal(db.database, () => AT, script.oneMind);
  const notifier = createNotifier({ database: db.database, quiet: QUIET, now: () => AT });
  const told = new Map<string, BrainState | undefined>();
  const views = new Map<string, TurnContext>();
  const brainTurns: string[] = [];
  const brainViews: TurnContext[] = [];
  const signals: AbortSignal[] = [];
  const spoken: string[] = [];
  const phone: string[] = [];
  const quietTimers: (() => void)[] = [];
  const context: Parameters<typeof buildContext>[0] = {
    journal, system: () => "", threads: () => [], label: (conv) => conv, tasksLine: async () => undefined, deferredLine: async () => undefined,
    timeZone: "UTC", now: () => AT, oneMind: script.oneMind,
  };
  const intake: ReturnType<typeof createIntake> = createIntake({
    journal, oneMind: script.oneMind, judge: script.judge, now: () => AT, setTimer: (callback) => quietTimers.push(callback), clearTimer: () => {},
    talk: (input) => {
      if (input.mouth === undefined) {
        brainTurns.push(input.text);
        const words = script.brain(brainTurns.length, () => input.onSegmentEnd?.(), input.signal);
        signals.push(input.signal);
        return (async function* () {
          brainViews.push(await buildContext(context, input.conv, { seq: input.seq, text: input.text, wake: true, oneMind: input.oneMind }));
          let full = "";
          for await (const delta of words) { full += delta; yield delta; }
          if (input.signal.aborted) return;
          await journal.add({ kind: "agent_said", conv: input.conv, payload: { reply_to: input.seq, full, heard: full, interrupted: false, mind: "brain", ...(twoMinds(input.conv, input.oneMind ?? script.oneMind?.()) ? unspokenYet(full) : {}) } });
        })();
      }
      told.set(input.text, input.mouth.brain);
      const route = input.text.startsWith("ask") ? "brain" : input.text.startsWith("fast") ? "fast" : "silent";
      input.mouth.onRoute(route);
      return (async function* () {
        views.set(input.text, await buildContext(context, input.conv, { seq: input.seq, text: input.text, mouth: input.mouth! }));
        yield route === "silent" ? "[SILENT]" : script.mouth ?? "[SILENT]";
      })();
    },
    think: async (conv, seq, text) => {
      await notifier.enqueue({ id: `think-${seq}`, taskId: `think:${seq}`, revision: 0, kind: "think", priority: 2, conv, text });
      void delivery.take();
    },
  });
  const delivery = createDelivery({
    database: db.database, notifier, journal, wake: intake.wake,
    ports: { device: { send: script.send ?? (async (text) => { spoken.push(text); return { ok: true }; }) }, telegram: { send: async (text) => { phone.push(text); return { ok: false, reason: "no phone here" }; } } },
    quiet: () => QUIET, nightFacts: (row) => nightFacts({ database: db.database, presence: { lastOwnerInputAt: () => undefined } }, row), now: () => AT, setTimer: () => 0, clearTimer: () => {}, onStage: () => {},
  });
  intake.wakeThrough({ runWake: (...args) => delivery.runWake(...args), onOwnerIdle: () => delivery.take() });
  delivery.start();
  const say = async (text: string) => { for await (const _ of intake.owner("device", text)) { /* The room reads the reply. */ } };
  const acknowledged = async () => (await notifier.list("acknowledged")).map((row) => row.id);
  /** The owner's speech, as the room reports it: while it lasts the brain's words wait for the slot; its quiet tail over, they are spoken. */
  const speaking = async (active: boolean) => {
    intake.report("device", "owner", active);
    if (!active) await quietOver();
    await settle();
  };
  const quietOver = async () => {
    for (const fire of quietTimers.splice(0)) fire();
    await settle();
  };
  /** Notes as `post_note` writes them (`post-note.ts`), told in one wake. */
  const note = async (...texts: string[]) => {
    for (const [index, text] of texts.entries()) {
      const row = await notifier.enqueue({ id: `note-${index + 1}`, taskId: `note:self:${index + 1}`, revision: 0, kind: "note", priority: 2, conv: "device", text: `[note] ${text}` });
      await journal.add({ kind: "note", conv: "self", payload: { to: "device", text, row: row.id } });
    }
    void delivery.take();
    await settle();
  };
  /** Any later trigger of delivery: every row still pending is taken again. */
  const retake = async () => { await delivery.take(); await settle(); };
  /** A reminder that is due: the next wake of the conversation. */
  const remind = async (text: string) => {
    await notifier.enqueue({ id: "reminder-1", taskId: "reminder:1", revision: 0, kind: "reminder", priority: 2, conv: "device", text });
    void delivery.take();
    await settle();
  };
  /** A message of the owner's that the mouth gave to the brain, with no trigger of its own; its row. */
  const think = async (text: string) => {
    const seq = await journal.add({ kind: "owner_said", conv: "device", payload: { text } });
    return (await notifier.enqueue({ id: `think-${seq}`, taskId: `think:${seq}`, revision: 0, kind: "think", priority: 2, conv: "device", text })).id;
  };
  /** The end of a task that the owner started here. */
  const taskEnd = async (id: string) => {
    await db.database.run(
      `INSERT INTO ha_tasks (id, project, request_key, objective, title, constraints, acceptance, state, created_at, conv, started_via)
       VALUES (?, 'fixture', ?, 'fixture work', 'Report', '[]', '[]', 'completed', ?, 'device', 'voice')`, id, id, AT);
    await notifier.enqueue({ id: `done-${id}`, taskId: id, revision: 0, kind: "completed", priority: 2, text: "the report" });
    await retake();
  };
  /** The mouth's reply has played, and the room is quiet. */
  const mouthPlayed = async () => {
    for (const active of [true, false]) intake.report("device", "agent", active);
    await quietOver();
  };
  /** The talk a mouth turn read, without its last message. */
  const talkOf = (text: string) => views.get(text)!.messages.slice(0, -1).map((message) => message.text);
  /** The brain's rows, as the journal holds them. */
  const replies = async () => (await journal.history("device", 10_000)).filter((event) => event.payload.mind === "brain").map((event) => event.payload);
  const outcomes = async () => (await db.database.all<{ outcome: string }>("SELECT json_extract(payload, '$.outcome') AS outcome FROM ha_events WHERE kind = 'delivery' ORDER BY seq")).map((row) => row.outcome);
  /** What delivery wrote for each row: the row, its outcome and the wake that told it. */
  const deliveries = async () => (await db.database.all<{ payload: string }>("SELECT payload FROM ha_events WHERE kind = 'delivery' ORDER BY seq")).map((row) => {
    const payload = JSON.parse(row.payload) as { row: string; outcome: string; wake: number };
    return [payload.row, payload.outcome, payload.wake] as const;
  });
  /** What a brain turn started now would read of the talk. */
  const brainNow = async () => (await buildContext(context, "device", { seq: Number.MAX_SAFE_INTEGER, text: "", wake: true })).messages.slice(0, -1);
  const stop = async () => { await settle(); intake.close(); delivery.stop(); };
  return { db, intake, signals, outcomes, deliveries, brainNow, phone, standby: delivery.standby, think, taskEnd, mouthPlayed, stop, say, speaking, quietOver, note, remind, retake, told, views, brainViews, talkOf, replies, spoken, brainTurns, acknowledged, close: async () => { await settle(); delivery.stop(); await db.close(); } };
};

test("the words of the running turn are told once, and the next turn is told only with words that were not answered", async () => {
  const gates = [gate(), gate()];
  const t = await rig({ brain: async function* (turn) { await gates[turn - 1]!.opened; yield "好了。"; } });
  try {
    await t.say("ask weather");
    await until(() => t.brainTurns.length === 1);
    // Each of these ends with a take() that gives the running turn's row again.
    await t.say("room talk");
    await settle();
    await t.say("how is it going");
    const first = { since: AT, words: ["ask weather"], finished: false };
    expect(t.told.get("how is it going")).toEqual({ ...first, queued: [] });
    await t.say("ask music");
    await settle();
    await t.say("and now");
    expect(t.told.get("and now")).toEqual({ ...first, queued: ["ask music"] });
    gates[0]!.open();
    await until(() => t.brainTurns.length === 2);
    await t.say("still there");
    expect(t.told.get("still there")).toEqual({ since: AT, words: ["ask music"], finished: false, queued: [] });
    gates[1]!.open();
    await settle();
    await t.say("later");
    expect(t.told.get("later")).toBeUndefined();
    expect(t.brainTurns).toHaveLength(2);
    expect(await t.acknowledged()).toHaveLength(2);
  } finally {
    await t.close();
  }
});

test("a turn that fails after its row was given again runs again at once, with its words", async () => {
  // Purpose: the reason the row stays in `waiting`: nobody speaks and no take() runs after the failure, and the owner still gets his answer.
  const gates = [gate(), gate()];
  const t = await rig({ brain: async function* (turn) {
    await gates[turn - 1]!.opened;
    if (turn === 1) throw new Error("model call failed");
    yield "好了。";
  } });
  try {
    await t.say("ask weather");
    await until(() => t.brainTurns.length === 1);
    await t.say("room talk");
    await settle();
    gates[0]!.open();
    await until(() => t.brainTurns.length === 2);
    await t.say("how is it going");
    expect(t.told.get("how is it going")).toEqual({ since: AT, words: ["ask weather"], finished: false, queued: [] });
    gates[1]!.open();
    await settle();
    expect(await t.acknowledged()).toEqual(["think-1"]);
  } finally {
    await t.close();
  }
});

for (const queued of [false, true]) {
  test(`after an interruption the mouth reads no working or finished line${queued ? ", only the words that wait" : ""}, and both minds read what was heard and what was not`, async () => {
    // Purpose: the interrupting words are answered as soon as the slot is free, while the brain turn's entry is still there, and that very reply must already read what the owner missed.
    const playing = gate();
    const cut = gate();
    const second = gate();
    const t = await rig({
      brain: async function* (turn) { if (turn > 1) await second.opened; yield "明天有雨，记得带伞。"; },
      send: async () => { playing.open(); await cut.opened; return { ok: true, cut: true, heard: "明天有雨" }; },
    });
    try {
      await t.say("ask weather");
      await playing.opened;
      const first = queued ? "ask music" : "wait";
      const interrupting = t.say(first);
      cut.open();
      await interrupting;
      const missed = "wrote at 2026-11-13 14:05, the owner has heard only the words above. The whole answer: «明天有雨，记得带伞。»";
      const seen = ["[your brain, spoken to the owner] 明天有雨", `[unheard] You were interrupted here: of this answer, which your brain ${missed}`];
      expect(t.told.get(first)).toBeUndefined();
      expect(t.talkOf(first).slice(-seen.length)).toEqual(seen);
      await settle();
      await t.say("and now");
      expect(t.told.get("and now")).toEqual(queued ? { since: AT, words: ["ask music"], finished: false, queued: [] } : undefined);
      // What the owner heard of the cut answer stays in the view.
      expect(t.talkOf("and now")).toEqual(expect.arrayContaining(seen));
      expect(t.brainTurns).toHaveLength(queued ? 2 : 1);
      if (queued) {
        const lines = t.brainViews[1]!.messages.slice(0, -1);
        const at = lines.findIndex((message) => message.text === "明天有雨");
        expect(lines.slice(at, at + 2)).toEqual([{ role: "assistant", text: "明天有雨" }, { role: "user", text: `[unheard] You were interrupted here: of this answer, which you ${missed}` }]);
      }
    } finally {
      second.open();
      await t.close();
    }
  });
}

test("an answer cut before its first word is told to both minds as not heard at all, with its whole text (k-cutwork-1)", async () => {
  const t = await rig({ brain: async function* () { yield "明天有雨。"; }, send: async () => ({ ok: true, cut: true }) });
  try {
    await t.say("ask weather");
    await settle();
    await t.say("ask again");
    await settle();
    const missed = "wrote this for the owner at 2026-11-13 14:05, and he has not heard it: «明天有雨。»";
    expect(t.talkOf("ask again").at(-1)).toBe(`[unheard] Your brain ${missed}`);
    // No empty line of its own stands where the owner heard nothing.
    const lines = t.brainViews[1]!.messages.slice(0, -1);
    expect(lines).toContainEqual({ role: "user", text: `[unheard] You ${missed}` });
    expect(lines.some((message) => message.text === "")).toBe(false);
  } finally {
    await t.close();
  }
});

for (const literal of [false, true]) {
  test(`${literal ? "a literal note" : "an answer"} that waits for the slot is not in the mouth's view, and is once it is spoken`, async () => {
    // Purpose: its row is written when its text ends, before the room is quiet enough to speak it, and the mouth must not take it for something the owner knows.
    const words = literal ? "记得喝水。" : "明天有雨。";
    const answer = gate();
    const t = await rig({ brain: async function* () { await answer.opened; yield words; } });
    try {
      if (!literal) await t.say("ask weather");
      await t.speaking(true);
      answer.open();
      if (literal) await t.note(words);
      await settle();
      expect(await t.replies()).toEqual([{ reply_to: expect.any(Number), full: words, heard: "", unspoken: true, interrupted: false, mind: "brain" }]);
      expect(t.spoken).toEqual([]);
      await t.say("how is it going");
      expect(t.told.get("how is it going")).toEqual(literal ? undefined : { since: AT, words: ["ask weather"], finished: true, queued: [] });
      expect(t.talkOf("how is it going").join("\n")).not.toContain(words);
      expect(t.views.get("how is it going")!.facts.some((fact) => fact.name === "brain")).toBe(!literal);
      await t.speaking(false);
      expect(t.spoken).toEqual([words]);
      expect(await t.replies()).toEqual([{ reply_to: expect.any(Number), full: words, heard: words, interrupted: false, mind: "brain" }]);
      await t.say("and now");
      expect(t.told.get("and now")).toBeUndefined();
      expect(t.talkOf("and now")).toContain(`[your brain, spoken to the owner] ${words}`);
      expect(t.talkOf("and now").join("\n")).not.toContain("[unheard]");
      const brainLines = await t.brainNow();
      expect(brainLines).toContainEqual({ role: "assistant", text: words });
      expect(JSON.stringify(brainLines)).not.toContain("[unheard]");
      expect(t.brainTurns).toHaveLength(literal ? 0 : 1);
    } finally {
      await t.close();
    }
  });
}

/** A turn of two rounds: words, then a tool the test holds, then more words. The port plays the first segment until `stop` opens and then says what the owner heard of it. */
const twoRounds = async (heard: { ok: true; cut?: boolean; heard?: string }) => {
  const playing = gate();
  const stop = gate();
  const round = gate();
  const sent: string[] = [];
  const t = await rig({
    brain: async function* (_turn, segmentEnd, signal) {
      yield "我查一下天气。";
      segmentEnd();
      await Promise.race([round.opened, new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }))]);
      if (!signal.aborted) yield "明天有雨。";
    },
    send: async (text) => {
      sent.push(text);
      if (sent.length > 1) return { ok: true };
      playing.open();
      await stop.opened;
      return heard;
    },
  });
  await t.say("ask weather");
  await playing.opened;
  return { ...t, sent, stop, round };
};

test("the owner cuts a segment while the brain works on: the turn is not stopped, its next segment waits for the slot and is spoken, and the row holds what was heard of both (k-cutwork-1)", async () => {
  const t = await twoRounds({ ok: true, cut: true, heard: "我查" });
  try {
    const interrupting = t.say("wait");
    t.stop.open();
    await interrupting;
    // The brain still works, so the interrupting reply is told that.
    expect(t.told.get("wait")).toEqual({ since: AT, words: ["ask weather"], finished: false, queued: [] });
    await t.speaking(true);
    t.round.open();
    await settle();
    expect(t.signals[0]!.aborted).toBe(false);
    expect(t.sent).toEqual(["我查一下天气。"]);
    expect(await t.replies()).toMatchObject([{ full: "我查一下天气。明天有雨。", heard: "", unspoken: true }]);
    await t.speaking(false);
    expect(t.sent).toEqual(["我查一下天气。", "明天有雨。"]);
    expect(await t.replies()).toEqual([{ reply_to: expect.any(Number), full: "我查一下天气。明天有雨。", heard: "我查 明天有雨。", interrupted: true, mind: "brain" }]);
    expect(await t.outcomes()).toEqual(["cut"]);
    expect(t.brainTurns).toHaveLength(1);
  } finally {
    await t.close();
  }
});

test("abort while a segment is spoken stops the brain turn too, and nothing more is spoken (k-cutwork-1)", async () => {
  const t = await twoRounds({ ok: true, cut: true, heard: "我查" });
  try {
    await t.intake.abort("device");
    expect(t.signals[0]!.aborted).toBe(true);
    t.stop.open();
    t.round.open();
    await settle();
    expect(t.sent).toEqual(["我查一下天气。"]);
    expect(await t.replies()).toEqual([{ reply_to: expect.any(Number), full: "我查一下天气。", heard: "我查", interrupted: true, mind: "brain" }]);
    expect(await t.outcomes()).toEqual(["cut"]);
  } finally {
    await t.close();
  }
});

for (const stopping of [false, true]) {
  test(`abort while the brain only thinks stops its turn and nothing is spoken${stopping ? "; a stopping host writes no row of it" : ""} (k-cutwork-1)`, async () => {
    const t = await rig({ brain: async function* (_turn, _segmentEnd, signal) {
      yield "明天";
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    } });
    try {
      await t.say("ask weather");
      await until(() => t.brainTurns.length === 1);
      await settle();
      if (stopping) t.intake.close();
      await t.intake.abort("device");
      await settle();
      expect(t.signals[0]!.aborted).toBe(true);
      expect(t.spoken).toEqual([]);
      expect(await t.replies()).toEqual(stopping ? [] : [{ reply_to: expect.any(Number), full: "明天", heard: "", interrupted: true, mind: "brain" }]);
    } finally {
      await t.close();
    }
  });
}

test("a failed send leaves the row unspoken and its notification pending, and the retry tells it once (k-cutwork-1)", async () => {
  const retried = gate();
  const free = gate();
  const sent: string[] = [];
  const t = await rig({
    brain: async function* () { yield "明天有雨。"; },
    send: async (text) => {
      sent.push(text);
      if (sent.length === 1) return { ok: false, reason: "scripted transport failure" };
      retried.open();
      await free.opened;
      return { ok: true };
    },
  });
  try {
    await t.say("ask weather");
    // The end of an owner turn takes the pending row again; the test looks while that retry is spoken.
    await t.say("room talk");
    await retried.opened;
    const missed = { reply_to: expect.any(Number), full: "明天有雨。", heard: "", unspoken: true, interrupted: false, mind: "brain" };
    expect((await t.replies())[0]).toEqual(missed);
    expect(await t.acknowledged()).toEqual([]);
    free.open();
    await settle();
    expect(await t.replies()).toEqual([missed, { reply_to: expect.any(Number), full: "明天有雨。", heard: "明天有雨。", interrupted: false, mind: "brain" }]);
    expect(await t.acknowledged()).toEqual(["think-1"]);
    await t.say("more room talk");
    await settle();
    expect(sent).toHaveLength(2);
  } finally {
    free.open();
    await t.close();
  }
});

for (const cut of [false, true]) {
  const first = cut ? "cut" : "whole";
  test(`a later send that fails keeps the record of a ${first} first segment: the retry and the mouth read what was heard, the row stays pending until it is told (k-cutwork-1)`, async () => {
    // Purpose: words the owner heard are never told to either mind as unheard because the board went away after them.
    const retried = gate();
    const free = gate();
    const sent: string[] = [];
    const t = await rig({
      brain: async function* (turn, segmentEnd) {
        if (turn === 1) { yield "我查一下天气。"; segmentEnd(); }
        yield "明天有雨。";
      },
      send: async (text) => {
        sent.push(text);
        if (sent.length === 1) return cut ? { ok: true, cut: true, heard: "我查" } : { ok: true };
        if (sent.length === 2) return { ok: false, reason: "the board went away" };
        retried.open();
        await free.opened;
        return { ok: true };
      },
    });
    try {
      const heard = cut ? "我查" : "我查一下天气。";
      const partly = { reply_to: expect.any(Number), full: "我查一下天气。明天有雨。", heard, interrupted: true, mind: "brain" };
      await t.say("ask weather");
      await t.say("room talk");
      await retried.opened;
      expect((await t.replies())[0]).toEqual(partly);
      expect(await t.acknowledged()).toEqual([]);
      const missed = "wrote at 2026-11-13 14:05, the owner has heard only the words above. The whole answer: «我查一下天气。明天有雨。»";
      const lines = t.brainViews[1]!.messages.slice(0, -1);
      const at = lines.findIndex((message) => message.text === heard);
      expect(lines.slice(at, at + 2)).toEqual([{ role: "assistant", text: heard }, { role: "user", text: `[unheard] You were interrupted here: of this answer, which you ${missed}` }]);
      const asking = t.say("how is it going");
      free.open();
      await asking;
      expect(t.talkOf("how is it going")).toEqual(expect.arrayContaining([`[your brain, spoken to the owner] ${heard}`, `[unheard] You were interrupted here: of this answer, which your brain ${missed}`]));
      await settle();
      expect(sent).toEqual(["我查一下天气。", "明天有雨。", "明天有雨。"]);
      expect((await t.replies())[0]).toEqual(partly);
      expect((await t.replies())[1]).toMatchObject({ full: "明天有雨。", heard: "明天有雨。" });
      expect(await t.acknowledged()).toEqual(["think-1"]);
      await t.say("more room talk");
      await settle();
      expect(sent).toHaveLength(3);
    } finally {
      free.open();
      await t.close();
    }
  });

  test(`when a later note fails to send, a ${first} first note is told and the retry sends only the others (k-cutwork-1)`, async () => {
    // Purpose: a note is spoken as written, with no model turn that could leave out what the owner already heard.
    const sent: string[] = [];
    const t = await rig({
      brain: async function* () { yield "[SILENT]"; },
      send: async (text) => {
        sent.push(text);
        if (sent.length === 1) return cut ? { ok: true, cut: true, heard: "记得" } : { ok: true };
        return sent.length === 2 ? { ok: false, reason: "the board went away" } : { ok: true };
      },
    });
    try {
      await t.note("记得喝水。", "今天有雪。", "早点睡。");
      expect(sent).toEqual(["记得喝水。", "今天有雪。"]);
      expect(await t.acknowledged()).toEqual(["note-1"]);
      expect(await t.outcomes()).toEqual([cut ? "cut" : "sent"]);
      expect(await t.replies()).toEqual([{ reply_to: expect.any(Number), full: "记得喝水。\n\n今天有雪。\n\n早点睡。", heard: cut ? "记得" : "记得喝水。", interrupted: true, mind: "brain" }]);
      await t.retake();
      expect(sent).toEqual(["记得喝水。", "今天有雪。", "今天有雪。", "早点睡。"]);
      expect((await t.acknowledged()).sort()).toEqual(["note-1", "note-2", "note-3"]);
      expect((await t.replies())[1]).toMatchObject({ full: "今天有雪。\n\n早点睡。", heard: "今天有雪。\n\n早点睡。", interrupted: false });
      expect(t.brainTurns).toEqual([]);
    } finally {
      await t.close();
    }
  });
}

for (const during of ["generation", "the quiet wait"]) {
  test(`the mouth switched off during ${during}: the answer keeps its two minds and is spoken, and the next wake has one mind (k-cutwork-1)`, async () => {
    // Purpose: a wake keeps the mode it was admitted in, so a switch in /model never leaves a finished answer waiting or marks it heard before it is.
    let oneMind = false;
    const answer = gate();
    const t = await rig({
      oneMind: () => oneMind,
      brain: async function* (turn) { if (turn === 1) await answer.opened; yield turn === 1 ? "明天有雨。" : "该喝水了。"; },
    });
    try {
      await t.say("ask weather");
      await t.speaking(true);
      if (during === "generation") oneMind = true;
      answer.open();
      await settle();
      t.intake.report("device", "owner", false);
      oneMind = true;
      const waits = { reply_to: expect.any(Number), full: "明天有雨。", heard: "", unspoken: true, interrupted: false, mind: "brain" };
      expect(await t.replies()).toEqual([waits]);
      // A wake that comes now waits for the turn that still has words to speak.
      await t.remind("drink water");
      expect(t.brainTurns).toHaveLength(1);
      expect(t.spoken).toEqual([]);
      await t.quietOver();
      expect(t.spoken).toEqual(["明天有雨。", "该喝水了。"]);
      const { unspoken: _, ...told } = waits;
      expect(await t.replies()).toEqual([{ ...told, heard: "明天有雨。" }, { ...told, full: "该喝水了。", heard: "该喝水了。" }]);
      expect((await t.acknowledged()).sort()).toEqual(["reminder-1", "think-1"]);
      expect(t.brainTurns.map((text) => text.includes(BRAIN_LINE))).toEqual([true, false]);
      expect(t.brainViews.map((view) => view.messages.at(-1)!.text.includes(VOICE_LINE))).toEqual([false, true]);
      expect(t.intake.isBusy("device")).toBe(false);
    } finally {
      answer.open();
      await t.close();
    }
  });
}

test("the mouth switched on while a one-mind wake runs: that wake ends as one mind does, and the next wake has two minds (k-cutwork-1)", async () => {
  // Purpose: the row of a wake admitted with one mind is never left `unspoken`, because nothing would settle it.
  let oneMind = true;
  const answer = gate();
  const t = await rig({ oneMind: () => oneMind, brain: async function* (turn) { if (turn === 1) await answer.opened; yield turn === 1 ? "该喝水了。" : "明天有雨。"; } });
  try {
    await t.remind("drink water");
    oneMind = false;
    // A wake that comes now waits for the conversation, which the one-mind wake holds.
    await t.note("早点睡。");
    expect(t.spoken).toEqual([]);
    answer.open();
    await settle();
    expect(t.spoken).toEqual(["该喝水了。", "早点睡。"]);
    await t.say("ask weather");
    await settle();
    // The mouth's silent reply holds nothing, so the next answer is spoken at once.
    expect(t.spoken).toEqual(["该喝水了。", "早点睡。", "明天有雨。"]);
    const row = (text: string) => ({ reply_to: expect.any(Number), full: text, heard: text, interrupted: false, mind: "brain" });
    const rows = await t.replies();
    expect(rows).toHaveLength(3);
    expect(rows).toEqual(expect.arrayContaining([row("该喝水了。"), row("早点睡。"), row("明天有雨。")]));
    expect(t.brainTurns.map((text) => text.includes(BRAIN_LINE))).toEqual([false, true]);
    expect((await t.acknowledged()).sort()).toEqual(["note-1", "reminder-1", expect.stringMatching(/^think-/)]);
    expect(t.intake.isBusy("device")).toBe(false);
  } finally {
    answer.open();
    await t.close();
  }
});

const notHeard = (text: string) => `[unheard] You wrote this for the owner at 2026-11-13 14:05, and he has not heard it: «${text}»`;
/** The row of an answer that was withdrawn before a word of it was spoken. */
const withdrawnRow = (full: string) => ({ reply_to: expect.any(Number), full, heard: "", unspoken: true, interrupted: true, mind: "brain" });

for (const during of ["the answer waits for the slot", "the brain still works"]) {
  test(`newer words for the brain, while ${during}: the old answer is not spoken, and the next brain turn starts at once and reads it with them (k-oldanswer-1)`, async () => {
    // Purpose: he never hears the answer to a question that he has already changed.
    const works = during === "the brain still works";
    const tool = gate();
    let toolDone = false;
    const old = "周五下午三点有空。";
    const t = await rig({
      mouth: "好，我看看。",
      brain: async function* (turn) {
        if (turn === 1 && works) { await tool.opened; toolDone = true; }
        yield turn === 1 ? old : "周四上午十点有空。";
      },
    });
    try {
      await t.say("ask 周五");
      await settle();
      expect(await t.replies()).toHaveLength(works ? 0 : 1);
      await t.say("ask 周四");
      tool.open();
      await settle();
      expect(toolDone).toBe(works);
      expect(t.signals[0]!.aborted).toBe(false);
      // The room has not reported the mouth's reply over, and no quiet time has passed.
      expect(t.brainTurns).toHaveLength(2);
      expect(t.spoken).toEqual([]);
      expect((await t.replies())[0]).toEqual(withdrawnRow(old));
      expect(await t.deliveries()).toEqual([["think-1", "withdrawn", expect.any(Number)]]);
      expect(await t.acknowledged()).toEqual(["think-1"]);
      const lines = t.brainViews[1]!.messages.map((message) => message.text);
      expect(lines.filter((line) => line === notHeard(old))).toHaveLength(1);
      expect(lines.at(-1)).toContain("ask 周四");
      expect(lines.at(-1)).not.toContain(old);
      // The board goes to standby: only an answer that was spoken can move to the phone.
      await t.standby("device", "left");
      await t.mouthPlayed();
      expect(t.spoken).toEqual(["周四上午十点有空。"]);
      expect(t.phone).toEqual([]);
      await t.say("how is it going");
      expect(t.talkOf("how is it going").join("\n")).not.toContain(old);
    } finally {
      tool.open();
      await t.close();
    }
  });
}

test("two changes in a row: neither old answer is spoken, the third turn reads both, and each row is told once although sweeps offer it again (k-oldanswer-1)", async () => {
  const gates = [gate(), gate(), gate()];
  const answers = ["周五有空。", "周四有空。", "周三有空。"];
  const t = await rig({ brain: async function* (turn) { await gates[turn - 1]!.opened; yield answers[turn - 1]!; } });
  try {
    await t.say("ask 周五");
    for (const [index, words] of ["ask 周四", "ask 周三"].entries()) {
      await until(() => t.brainTurns.length === index + 1);
      await t.say(words);
      await t.retake();
      gates[index]!.open();
    }
    await until(() => t.brainTurns.length === 3);
    await t.retake();
    const lines = t.brainViews[2]!.messages.map((message) => message.text);
    expect(lines).toEqual(expect.arrayContaining([notHeard(answers[0]!), notHeard(answers[1]!)]));
    gates[2]!.open();
    await t.retake();
    expect(t.spoken).toEqual(["周三有空。"]);
    expect(t.brainTurns).toHaveLength(3);
    const told = await t.deliveries();
    expect(told.map(([, outcome]) => outcome)).toEqual(["withdrawn", "withdrawn", "sent"]);
    expect(new Set(told.map(([row]) => row)).size).toBe(3);
    expect((await t.acknowledged()).sort()).toEqual(told.map(([row]) => row).sort());
  } finally {
    for (const each of gates) each.open();
    await t.close();
  }
});

for (const again of ["after a failed send", "to a new intake after a restart"]) {
  test(`a row offered again ${again}: newer words of the owner withdraw its answer (k-oldanswer-1)`, async () => {
    // Purpose: the rule reads the ids of the rows, because the words that intake holds in memory are gone by then.
    const restart = again !== "after a failed send";
    const sent: string[] = [];
    const answer = gate();
    const send: DeliveryPort["send"] = async (text) => {
      sent.push(text);
      if (sent.length > 1 || restart) return { ok: true };
      // The row is taken again at once; its answer then waits for the slot, because the owner speaks.
      before.intake.report("device", "owner", true);
      return { ok: false, reason: "the board went away" };
    };
    const before: Awaited<ReturnType<typeof rig>> = await rig({ send, brain: async function* () { yield "周五有空。"; } });
    let t = before;
    try {
      if (restart) await before.speaking(true);
      await before.say("ask 周五");
      await settle();
      expect(await before.acknowledged()).toEqual([]);
      if (restart) {
        await before.stop();
        t = await rig({ send, brain: async function* (turn) { await answer.opened; yield turn === 1 ? "周五有空。" : "周四有空。"; } }, before.db);
        await until(() => t.brainTurns.length === 1);
      }
      await t.speaking(true);
      answer.open();
      await t.retake();
      expect(await t.replies()).toHaveLength(2);
      await t.say("ask 周四");
      await settle();
      expect((await t.replies())[1]).toEqual(withdrawnRow("周五有空。"));
      expect(await t.deliveries()).toEqual([["think-1", "withdrawn", expect.any(Number)]]);
      await t.speaking(false);
      expect(sent).toHaveLength(restart ? 1 : 2);
      expect(await t.outcomes()).toEqual(["withdrawn", "sent"]);
    } finally {
      answer.open();
      await t.close();
    }
  });
}

test("an answer waits on when only its own row, or an older one whose turn had failed, is offered again (k-oldanswer-1)", async () => {
  const t = await rig({ brain: async function* (turn) {
    if (turn === 1) throw new Error("model call failed");
    yield turn === 2 ? "周四有空。" : "周五有空。";
  } });
  try {
    const older = await t.think("周五");
    await t.intake.wake("device", [older]);
    await settle();
    expect(await t.acknowledged()).toEqual([]);
    const newer = await t.think("周四");
    await t.speaking(true);
    await t.intake.wake("device", [newer]);
    await settle();
    await t.intake.wake("device", [newer]);
    await t.intake.wake("device", [older]);
    await settle();
    expect(t.brainTurns).toHaveLength(2);
    expect(await t.outcomes()).toEqual([]);
    await t.speaking(false);
    expect(t.spoken).toEqual(["周四有空。", "周五有空。"]);
    expect((await t.deliveries()).map(([row, outcome]) => [row, outcome])).toEqual([[newer, "sent"], [older, "sent"]]);
  } finally {
    await t.close();
  }
});

test("newer words that the mouth answered itself or was silent on do not withdraw an answer (k-oldanswer-1)", async () => {
  const t = await rig({ mouth: "好的。", brain: async function* () { yield "明天有雨。"; } });
  try {
    await t.speaking(true);
    await t.say("ask weather");
    await t.say("fast thanks");
    await t.say("room talk");
    await settle();
    expect(t.spoken).toEqual([]);
    expect(await t.outcomes()).toEqual([]);
    await t.speaking(false);
    expect(t.spoken).toEqual(["明天有雨。"]);
    expect(await t.outcomes()).toEqual(["sent"]);
    expect(t.brainTurns).toHaveLength(1);
  } finally {
    await t.close();
  }
});

test("words that the judge says were not for the agent do not withdraw an answer that waits, also when the mouth marks them for the brain (k-gate-1)", async () => {
  const t = await rig({
    mouth: "好的。", brain: async function* () { yield "明天有雨。"; },
    judge: (_conv, _seq, text) => ({ hears: false, decision: Promise.resolve({ silent: text === "ask mum", woken: false }) }),
  });
  try {
    await t.speaking(true);
    await t.say("ask weather");
    await settle();
    expect(t.brainTurns).toHaveLength(1);
    await t.say("ask mum");
    await settle();
    expect(t.spoken).toEqual([]);
    await t.speaking(false);
    expect(t.spoken).toEqual(["明天有雨。"]);
    expect(await t.outcomes()).toEqual(["sent"]);
    expect(t.brainTurns).toHaveLength(1);
  } finally {
    await t.close();
  }
});

for (const kind of ["a task's end", "a reminder"]) {
  test(`the answer to ${kind} holds no words of the owner, so his words for the brain do not withdraw it (k-oldanswer-1)`, async () => {
    const t = await rig({ brain: async function* (turn) { yield turn === 1 ? "报告写好了。" : "明天有雨。"; } });
    try {
      await t.say("room talk");
      await t.speaking(true);
      await (kind === "a reminder" ? t.remind("the report") : t.taskEnd("task-1"));
      expect(await t.replies()).toHaveLength(1);
      await t.say("ask weather");
      await settle();
      expect(t.brainTurns).toHaveLength(1);
      await t.speaking(false);
      expect(t.spoken).toEqual(["报告写好了。", "明天有雨。"]);
      expect(await t.outcomes()).toEqual(["sent", "sent"]);
    } finally {
      await t.close();
    }
  });
}

test("a reminder whose turn intake began with a row that was told already is spoken when newer words wait (k-oldanswer-1)", async () => {
  // Purpose: the number comes from the rows that delivery claimed; intake's own set still names the answered message.
  const gates = [gate(), gate()];
  const t = await rig({ brain: async function* (turn) { await gates[turn - 1]?.opened; yield ["明天有雨。", "该喝水了。", "音乐放好了。"][turn - 1]!; } });
  try {
    await t.say("ask weather");
    await until(() => t.brainTurns.length === 1);
    // The sweep gives intake both rows, because the first is still pending.
    await t.remind("drink water");
    gates[0]!.open();
    await until(() => t.brainTurns.length === 2);
    await t.speaking(true);
    gates[1]!.open();
    await settle();
    await t.say("ask music");
    await settle();
    expect(t.spoken).toEqual(["明天有雨。"]);
    expect((await t.deliveries()).map(([row, outcome]) => [row, outcome])).toEqual([["think-1", "sent"]]);
    await t.speaking(false);
    expect(t.spoken).toEqual(["明天有雨。", "该喝水了。", "音乐放好了。"]);
    expect((await t.deliveries()).map(([row, outcome]) => [row, outcome]).slice(0, 2)).toEqual([["think-1", "sent"], ["reminder-1", "sent"]]);
  } finally {
    for (const each of gates) each.open();
    await t.close();
  }
});

test("a fresh note in one wake with words of the owner keeps its slot, and the answer to those words is withdrawn (k-oldanswer-1)", async () => {
  const t = await rig({ brain: async function* (turn) { yield turn === 1 ? "周五有空。" : "周四有空。"; } });
  try {
    await t.speaking(true);
    const asked = await t.think("周五");
    await t.note("记得喝水。");
    await t.say("ask 周四");
    await settle();
    expect(t.brainTurns).toHaveLength(0);
    expect(await t.outcomes()).toEqual([]);
    await t.speaking(false);
    expect(t.spoken).toEqual(["记得喝水。", "周四有空。"]);
    expect((await t.deliveries()).map(([row, outcome]) => [row, outcome])).toEqual([["note-1", "sent"], [asked, "withdrawn"], [expect.stringMatching(/^think-/), "sent"]]);
  } finally {
    await t.close();
  }
});

test("with one mind nothing is withdrawn (k-oldanswer-1)", async () => {
  const answer = gate();
  const t = await rig({ oneMind: () => true, brain: async function* (turn) { if (turn === 1) await answer.opened; yield turn === 1 ? "周五有空。" : "周四有空。"; } });
  try {
    void t.intake.wake("device", [await t.think("周五")]);
    await until(() => t.brainTurns.length === 1);
    void t.intake.wake("device", [await t.think("周四")]);
    answer.open();
    await settle();
    expect(t.spoken).toEqual(["周五有空。", "周四有空。"]);
    expect(await t.outcomes()).toEqual(["sent", "sent"]);
  } finally {
    answer.open();
    await t.close();
  }
});

test("a reminder and words of the owner told in one text are withdrawn together, and the next turn reads the whole text (k-oldanswer-1)", async () => {
  const both = "周五有空。还有，该喝水了。";
  const t = await rig({ brain: async function* (turn) { yield turn === 1 ? both : "周四有空，记得喝水。"; } });
  try {
    await t.speaking(true);
    const asked = await t.think("周五");
    await t.remind("drink water");
    await t.say("ask 周四");
    await settle();
    expect(t.spoken).toEqual([]);
    const told = await t.deliveries();
    expect(told.map(([row, outcome]) => [row, outcome]).sort()).toEqual([["reminder-1", "withdrawn"], [asked, "withdrawn"]]);
    expect(new Set(told.map(([, , wake]) => wake)).size).toBe(1);
    expect((await t.acknowledged()).sort()).toEqual(["reminder-1", asked]);
    expect(t.brainViews[1]!.messages.map((message) => message.text)).toContain(notHeard(both));
  } finally {
    await t.close();
  }
});

test("newer words after a first segment was played: the second is not spoken, the brain reads what was heard and the whole answer, and the mouth nothing of it (k-oldanswer-1)", async () => {
  const tool = gate();
  const second = gate();
  const t = await rig({ brain: async function* (turn, segmentEnd) {
    if (turn > 1) { await second.opened; yield "周四有空。"; return; }
    yield "我查一下日历。";
    segmentEnd();
    await tool.opened;
    yield "周五有空。";
  } });
  try {
    await t.say("ask 周五");
    await settle();
    expect(t.spoken).toEqual(["我查一下日历。"]);
    await t.say("ask 周四");
    tool.open();
    await until(() => t.brainViews.length === 2);
    expect(await t.replies()).toEqual([{ reply_to: expect.any(Number), full: "我查一下日历。周五有空。", heard: "我查一下日历。", unspoken: true, interrupted: true, mind: "brain" }]);
    const lines = t.brainViews[1]!.messages;
    const at = lines.findIndex((message) => message.text === "我查一下日历。");
    expect(lines.slice(at, at + 2)).toEqual([
      { role: "assistant", text: "我查一下日历。" },
      { role: "user", text: "[unheard] You were interrupted here: of this answer, which you wrote at 2026-11-13 14:05, the owner has heard only the words above. The whole answer: «我查一下日历。周五有空。»" },
    ]);
    await t.say("how is it going");
    expect(t.talkOf("how is it going").join("\n")).not.toMatch(/日历|周五有空/);
    // The board goes to standby after a part was spoken: the withdrawn answer does not move to the phone.
    await t.standby("device", "left");
    second.open();
    await settle();
    expect(t.spoken).toEqual(["我查一下日历。", "周四有空。"]);
    expect(await t.outcomes()).toEqual(["withdrawn", "sent"]);
    expect(t.phone).toEqual([]);
  } finally {
    tool.open();
    second.open();
    await t.close();
  }
});
