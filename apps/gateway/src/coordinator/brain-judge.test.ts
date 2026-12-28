// The rule that decides whether the brain is woken: JEV's answer through one fixed threshold, two states of the conversation that wake it without asking JEV, optional voice tone cues, and "off" or a missing endpoint, which ask nobody (k-jev-1, k-jevoff-1, k-geminidecision-1).
import { expect, test } from "bun:test";
import { openDb } from "../db/open";
import type { JudgeAnswer, JudgeLine } from "../controller/judge";
import { createBrainJudge, wakesBrain } from "./brain-judge";
import { createJournal, type Conv } from "./journal";

const fast = (confidence: number, choice = "fast"): JudgeAnswer => ({ choice, confidence, ms: 200 });

test("fast or clarify at 0.8 or more does not wake the brain; 0.79, big, an error and a timeout wake it; no endpoint does not", () => {
  expect(wakesBrain(fast(1))).toEqual({ woken: false, reason: "judged" });
  expect(wakesBrain(fast(0.8))).toEqual({ woken: false, reason: "judged" });
  expect(wakesBrain(fast(0.94, "clarify"))).toEqual({ woken: false, reason: "judged" });
  expect(wakesBrain(fast(0.79))).toEqual({ woken: true, reason: "judged" });
  expect(wakesBrain(fast(0.79, "clarify"))).toEqual({ woken: true, reason: "judged" });
  expect(wakesBrain(fast(0.99, "big"))).toEqual({ woken: true, reason: "judged" });
  expect(wakesBrain(fast(0.99, "something else"))).toEqual({ woken: true, reason: "judged" });
  expect(wakesBrain({ error: "status 503", ms: 90 })).toEqual({ woken: true, reason: "error" });
  expect(wakesBrain({ error: "timeout", ms: 1000 })).toEqual({ woken: true, reason: "timeout" });
  expect(wakesBrain({ error: "no_endpoint", ms: 0 })).toEqual({ woken: false, reason: "no_endpoint" });
});

/** A rig on a temp database: the journal rows of a conversation and a scripted JEV. */
const rig = async (answer: JudgeAnswer | (() => Promise<JudgeAnswer>) = fast(1), model = "typesafe/jev-1.14") => {
  const db = await openDb(":memory:");
  const journal = createJournal(db.database);
  const asked: { text: string; lines: JudgeLine[]; audio?: Int16Array }[] = [];
  const stages: [string, Record<string, unknown> | undefined][] = [];
  const decide = createBrainJudge({
    database: db.database,
    model: () => model,
    onStage: (stage, fields) => void stages.push([stage, fields]),
    ask: async (input) => {
      asked.push({ text: input.text, lines: input.lines, ...(input.audio === undefined ? {} : { audio: input.audio }) });
      return typeof answer === "function" ? answer() : answer;
    },
  });
  const said = (conv: Conv, kind: "owner_said" | "agent_said", text: string, mind?: string) =>
    journal.add(kind === "owner_said"
      ? { kind, conv, payload: { text } }
      : { kind, conv, payload: { reply_to: 0, full: text, heard: text, interrupted: false, ...(mind === undefined ? {} : { mind }) } });
  return { db, decide, asked, stages, said };
};

test("the judge reads the newest four lines of the conversation before the message, each cut to 300 characters, and its answer is logged once", async () => {
  const t = await rig(fast(0.96));
  try {
    for (let n = 1; n <= 3; n += 1) {
      await t.said("device", "owner_said", `o${n}`);
      await t.said("device", "agent_said", `a${n}`, "mouth");
    }
    await t.said("page", "owner_said", "another conversation");
    const seq = await t.said("device", "owner_said", "now");
    expect(await t.decide("device", seq, "now", new AbortController().signal)).toEqual({ woken: false });
    expect(t.asked).toEqual([{ text: "now", lines: [
      { who: "owner", text: "o2" }, { who: "agent", text: "a2" }, { who: "owner", text: "o3" }, { who: "agent", text: "a3" },
    ] }]);
    expect(t.stages).toEqual([["judge", { conv: "device", seq, woken: false, reason: "judged", ms: 200, model: "typesafe/jev-1.14", choice: "fast", confidence: 0.96 }]]);
    await t.said("device", "owner_said", "y".repeat(400));
    await t.said("device", "agent_said", "ok", "mouth");
    await t.decide("device", await t.said("device", "owner_said", "next"), "next", new AbortController().signal);
    expect(t.asked.at(-1)!.lines.slice(-2)).toEqual([{ who: "owner", text: "y".repeat(300) }, { who: "agent", text: "ok" }]);
  } finally {
    await t.db.close();
  }
});

test("a held command or an open question wakes the brain without asking the judge; a newest row of the brain's asks the judge (k-wakestate-1)", async () => {
  const t = await rig(fast(1));
  const open = new AbortController().signal;
  try {
    // The mouth's row is newest: the judge is asked, and a confident fast leaves the brain asleep.
    await t.said("device", "agent_said", "hello", "mouth");
    expect(await t.decide("device", 10, "hi", open)).toEqual({ woken: false });
    expect(t.asked).toHaveLength(1);
    // The brain's row is newest: the brain speaking last is not a state, so the judge is asked.
    await t.said("device", "agent_said", "要不要以后每天汇报？", "brain");
    expect(await t.decide("device", 11, "好", open)).toEqual({ woken: false });
    expect(t.asked.at(-1)!.lines.at(-1)).toEqual({ who: "agent", text: "要不要以后每天汇报？" });
    expect(t.stages.at(-1)![1]).toMatchObject({ woken: false, reason: "judged" });
    // A row with no mind field is the brain's too: the judge is asked as well.
    await t.said("page", "agent_said", "an older row");
    expect(await t.decide("page", 12, "好", open)).toEqual({ woken: false });
    expect(t.asked.at(-1)!.lines.at(-1)).toEqual({ who: "agent", text: "an older row" });
    expect(t.stages.at(-1)![1]).toMatchObject({ woken: false, reason: "judged" });
    // A held command of the conversation.
    await t.said("device", "agent_said", "hello again", "mouth");
    await t.db.database.run("INSERT INTO ha_held_commands (conv, verb, args, candidates, offered_seq) VALUES ('device', 'cancel', '{}', '[]', 5)");
    expect(await t.decide("device", 13, "2", open)).toEqual({ woken: true });
    expect(t.stages.at(-1)![1]).toMatchObject({ woken: true, reason: "held" });
    await t.db.database.run("DELETE FROM ha_held_commands");
    // A pending question of a task started in the conversation.
    await t.db.database.run("INSERT INTO ha_tasks (id, project, request_key, objective, constraints, acceptance, state, conv, created_at) VALUES ('t1', 'p', 'k1', 'o', '[]', '[]', 'waiting_user', 'device', 1)");
    await t.db.database.run(
      "INSERT INTO ha_requests (id, task, kind, task_revision, input_redacted, action_digest, spoken_prompt, status, expires_at, created_at) VALUES ('r1', 't1', 'question', 1, '[]', 'd', 'Which one?', 'pending', 9, 1)",
    );
    expect(await t.decide("device", 14, "the first", open)).toEqual({ woken: true });
    expect(t.stages.at(-1)![1]).toMatchObject({ woken: true, reason: "question" });
    expect(t.asked).toHaveLength(3);
    // The question is not another conversation's: its mouth row there still asks the judge.
    await t.said("page", "agent_said", "hi there", "mouth");
    expect(await t.decide("page", 15, "hi", open)).toEqual({ woken: false });
    expect(t.asked).toHaveLength(4);
  } finally {
    await t.db.close();
  }
});

test("an answer that returns after the caller's abort decides nothing and logs no judge line", async () => {
  const controller = new AbortController();
  const t = await rig(async () => {
    controller.abort();
    return { choice: "fast", confidence: 0.95, ms: 5, tone: { label: "frustrated", confidence: 0.9 } };
  });
  try {
    await t.said("device", "agent_said", "hello", "mouth");
    expect(await t.decide("device", 3, "hi", controller.signal)).toEqual({ woken: true });
    expect(t.stages).toEqual([]);
  } finally {
    await t.db.close();
  }
});

test("\"off\" makes no JEV call and wakes nobody; a held command still wakes the brain with reason held (k-jevoff-1)", async () => {
  const open = new AbortController().signal;
  const t = await rig(fast(1), "off");
  try {
    await t.said("device", "agent_said", "hello", "mouth");
    expect(await t.decide("device", 10, "hi", open)).toEqual({ woken: false });
    expect(t.asked).toEqual([]);
    expect(t.stages).toEqual([["judge", { conv: "device", seq: 10, woken: false, reason: "off" }]]);
    // The state rules run before "off": a held command wakes the brain with no JEV call either.
    await t.db.database.run("INSERT INTO ha_held_commands (conv, verb, args, candidates, offered_seq) VALUES ('device', 'cancel', '{}', '[]', 5)");
    expect(await t.decide("device", 11, "2", open)).toEqual({ woken: true });
    expect(t.stages.at(-1)![1]).toMatchObject({ woken: true, reason: "held" });
    expect(t.asked).toEqual([]);
  } finally {
    await t.db.close();
  }
});

test("a JEV answer with no endpoint wakes nobody; an error and a timeout still wake the brain (k-jevoff-1)", async () => {
  const open = new AbortController().signal;
  const cases: [JudgeAnswer, boolean, string][] = [
    [{ error: "no_endpoint", ms: 0 }, false, "no_endpoint"],
    [{ error: "status 503", ms: 90 }, true, "error"],
    [{ error: "timeout", ms: 1000 }, true, "timeout"],
  ];
  for (const [answer, woken, reason] of cases) {
    const t = await rig(answer);
    try {
      await t.said("device", "agent_said", "hello", "mouth");
      expect(await t.decide("device", 3, "hi", open)).toEqual({ woken });
      expect(t.stages.at(-1)![1]).toMatchObject({
        woken, reason, model: "typesafe/jev-1.14",
        ...(reason === "error" && "error" in answer ? { error: answer.error } : {}),
      });
      if (reason !== "error") expect(t.stages.at(-1)![1]).not.toHaveProperty("error");
    } finally {
      await t.db.close();
    }
  }
});

// Proves one live model read supplies both the scripted ask and its answered stage line.
test("the judge asks and logs the same model even if the next live read would change it", async () => {
  const db = await openDb(":memory:");
  const stages: Record<string, unknown>[] = [];
  const asked: string[] = [];
  let reads = 0;
  const decide = createBrainJudge({
    database: db.database,
    model: () => ++reads === 1 ? "google/gemini-decision-1" : "off",
    onStage: (_stage, fields) => { stages.push(fields!); },
    ask: async (_input, model) => { asked.push(model); return fast(0.96); },
  });
  try {
    expect(await decide("device", 1, "hi", new AbortController().signal)).toEqual({ woken: false });
    expect(reads).toBe(1);
    expect(asked).toEqual(["google/gemini-decision-1"]);
    expect(stages).toEqual([{
      conv: "device", seq: 1, woken: false, reason: "judged", ms: 200,
      model: "google/gemini-decision-1", choice: "fast", confidence: 0.96,
    }]);
  } finally {
    await db.close();
  }
});

test("the judge's lines start after the conversation's newest reset (k-turnabort-1)", async () => {
  // Purpose: what was said before a reset is not what was just said, so the judge reads only the lines
  // above the reset; a summary does not cut, because the last lines said are still the last lines.
  const t = await rig(fast(1));
  try {
    await t.said("device", "owner_said", "old question");
    await t.said("device", "agent_said", "old answer", "mouth");
    await t.db.database.run("INSERT INTO ha_events (at, kind, conv, payload) VALUES (1, 'reset', 'device', '{}')");
    await t.said("device", "owner_said", "o1");
    await t.said("device", "agent_said", "a1", "mouth");
    const seq = await t.said("device", "owner_said", "now");
    expect(await t.decide("device", seq, "now", new AbortController().signal)).toEqual({ woken: false });
    expect(t.asked).toEqual([{ text: "now", lines: [{ who: "owner", text: "o1" }, { who: "agent", text: "a1" }] }]);
  } finally {
    await t.db.close();
  }
});

test("audio is forwarded to ask, tone passes through unchanged (including neutral at 0.3) with stage fields, and error/absent tone yields no tone (k-geminidecision-1)", async () => {
  const audio = new Int16Array([12, -34, 56]);
  const toned = await rig({
    choice: "fast",
    confidence: 0.93,
    ms: 140,
    tone: { label: "neutral", confidence: 0.3 },
  }, "google/gemini-decision-1");
  try {
    const decision = await toned.decide("device", 5, "怎么又慢了", new AbortController().signal, audio);
    expect(toned.asked[0]!.audio).toBe(audio);
    expect(decision).toEqual({
      woken: false,
      tone: { label: "neutral", confidence: 0.3 },
    });
    expect(toned.stages).toEqual([["judge", {
      conv: "device",
      seq: 5,
      woken: false,
      reason: "judged",
      ms: 140,
      model: "google/gemini-decision-1",
      choice: "fast",
      confidence: 0.93,
      tone: "neutral",
      toneConfidence: 0.3,
    }]]);
  } finally {
    await toned.db.close();
  }

  const failed = await rig({ error: "status 503", ms: 90 }, "google/gemini-decision-1");
  try {
    const decision = await failed.decide("device", 6, "hi", new AbortController().signal, audio);
    expect(decision).toEqual({ woken: true });
    expect("tone" in decision).toBe(false);
  } finally {
    await failed.db.close();
  }

  const untoned = await rig(fast(0.95), "google/gemini-decision-1");
  try {
    const decision = await untoned.decide("device", 7, "好的", new AbortController().signal, audio);
    expect(decision).toEqual({ woken: false });
    expect("tone" in decision).toBe(false);
    expect(untoned.stages[0]![1]).not.toHaveProperty("tone");
    expect(untoned.stages[0]![1]).not.toHaveProperty("toneConfidence");
  } finally {
    await untoned.db.close();
  }

  // Default ask seam without a Gemini key returns no_endpoint cleanly without calling the network (T13).
  const db = await openDb(":memory:");
  const stages: [string, Record<string, unknown> | undefined][] = [];
  const defaultDecide = createBrainJudge({
    database: db.database,
    model: () => "google/gemini-decision-1",
    geminiKey: "",
    onStage: (stage, fields) => void stages.push([stage, fields]),
  });
  try {
    expect(await defaultDecide("device", 8, "hi", new AbortController().signal)).toEqual({ woken: false });
    expect(stages).toEqual([["judge", { conv: "device", seq: 8, woken: false, reason: "no_endpoint", ms: 0, model: "google/gemini-decision-1" }]]);
  } finally {
    await db.close();
  }
});
