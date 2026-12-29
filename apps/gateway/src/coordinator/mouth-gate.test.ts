// Purpose: no word, end, failure or mark of the mouth counts before the judge's answer; a silent answer stops the mouth and leaves one silent row and no wake; every other answer lets the mouth go on as with no judge; the owner's cut during the wait wins (k-gate-1).
import { beforeAll, expect, test } from "bun:test";
import { initializeLogger, llm } from "@livekit/agents";
import { HomeLLM } from "../channels/voice/home-llm";
import type { JudgeAnswer } from "../controller/judge";
import type { Route } from "../controller/mouth-route";
import type { TurnInput } from "../controller/turn";
import { openDb } from "../db/open";
import type { VoiceTone } from "../types";
import { createBrainJudge } from "./brain-judge";
import { createIntake, type IntakeDeps, type JudgeDecision } from "./intake";
import { createJournal, type Conv } from "./journal";

beforeAll(() => { initializeLogger({ pretty: false, level: "silent" }); });

const SPEAKS: JudgeDecision = { silent: false, woken: false };
const SILENT: JudgeDecision = { silent: true, woken: false };
/** The row of the mouth's own silence, as `controller/turn.ts` writes it. */
const SILENT_ROW = { reply_to: 1, full: "[SILENT]", heard: "", interrupted: false, mind: "mouth", route: "silent" };
const HELD = "INSERT INTO ha_held_commands (conv, verb, args, candidates, offered_seq) VALUES ('device', 'cancel', '{}', '[]', 5)";
const QUESTION = [
  "INSERT INTO ha_tasks (id, project, request_key, objective, constraints, acceptance, state, conv, created_at) VALUES ('t1', 'p', 'k1', 'o', '[]', '[]', 'waiting_user', 'device', 1)",
  "INSERT INTO ha_requests (id, task, kind, task_revision, input_redacted, action_digest, spoken_prompt, status, expires_at, created_at) VALUES ('r1', 't1', 'question', 1, '[]', 'd', 'Which one?', 'pending', 9, 1)",
];

/** Long enough for everything that waits on nothing scripted to run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
const aborted = (signal: AbortSignal) => new Promise<void>((resolve) => {
  if (signal.aborted) resolve();
  else signal.addEventListener("abort", () => resolve(), { once: true });
});

/** Intake over a scripted mouth and a judge that answers when the test says so; `got` holds the words as the channel gets them. */
const rig = async (mouth: (input: TurnInput, attempt: number) => AsyncIterable<string>, over: Partial<IntakeDeps> = {}) => {
  const db = await openDb(":memory:");
  const answer = Promise.withResolvers<JudgeDecision>();
  const inputs: TurnInput[] = [];
  const thinks: number[] = [];
  const wakes: unknown[] = [];
  const failures: string[] = [];
  const got: string[] = [];
  let asks = 0;
  const intake = createIntake({
    journal: createJournal(db.database),
    talk: (input) => { inputs.push(input); return mouth(input, inputs.length); },
    judge: () => { asks += 1; return { hears: false, decision: answer.promise }; },
    think: async (_conv, seq) => { thinks.push(seq); },
    onStage: (stage, fields) => { if (stage === "brain_wake") wakes.push(fields); },
    ...over,
  });
  const say = async (text = "words", conv: Conv = "device", options: { audio?: Int16Array } = {}) => {
    for await (const delta of intake.owner(conv, text, { ...options, onCut: () => { failures.push("cut"); }, onAttemptFailed: () => { failures.push("failed"); } })) got.push(delta);
  };
  const rows = async (kind: "agent_said" | "turn_failed") =>
    (await db.database.all<{ payload: string }>("SELECT payload FROM ha_events WHERE kind = ? ORDER BY seq", kind)).map((row) => JSON.parse(row.payload) as Record<string, unknown>);
  return { db, intake, answer, inputs, thinks, wakes, failures, got, say, rows, asks: () => asks };
};

/** The real rule over a scripted answer of the model. */
const ruled = (db: Awaited<ReturnType<typeof openDb>>, answer: JudgeAnswer, model = "typesafe/jev-1.16") => {
  let asked = 0;
  return { judge: createBrainJudge({ database: db.database, model: () => model, onStage: () => {}, ask: async () => { asked += 1; return answer; } }), asked: () => asked };
};

test("a silent answer: only the marker, the mouth's request aborted at once, one silent row and no wake, also after a [BRAIN] and a first delta", async () => {
  for (const spoke of [false, true]) {
    const t = await rig(async function* (input) {
      if (!spoke) {
        await aborted(input.signal);
        return;
      }
      input.mouth?.onRoute("brain");
      yield "好，我";
      yield "查一下。";
    });
    try {
      const said = t.say();
      await settle();
      expect(t.got).toEqual([]);
      expect(t.inputs[0]!.signal.aborted).toBe(false);
      t.answer.resolve(SILENT);
      await said;
      expect(t.got).toEqual(["[SILENT]"]);
      expect(t.inputs).toHaveLength(1);
      expect(t.inputs[0]!.signal.aborted).toBe(true);
      expect(await t.rows("agent_said")).toEqual([SILENT_ROW]);
      expect(t.thinks).toEqual([]);
      expect(t.wakes).toEqual([{ conv: "device", seq: 1, route: "silent", woken: false }]);
      expect(t.failures).toEqual([]);
    } finally {
      await t.db.close();
    }
  }
});

test("a mouth that marks [BRAIN] only after the silent answer wakes nobody, and one that never ends holds nothing", async () => {
  let late = () => {};
  const t = await rig(async function* (input) {
    await aborted(input.signal);
    late = () => input.mouth?.onRoute("brain");
    await new Promise(() => {});
  });
  try {
    t.answer.resolve(SILENT);
    await t.say();
    late();
    expect(t.got).toEqual(["[SILENT]"]);
    expect(t.thinks).toEqual([]);
    expect(t.wakes).toEqual([{ conv: "device", seq: 1, route: "silent", woken: false }]);
  } finally {
    await t.db.close();
  }
});

test("the channel ends a silenced reply as it ends the mouth's own silence: voice_reply end silent", async () => {
  const t = await rig(async function* () { yield "好的。"; });
  try {
    t.answer.resolve(SILENT);
    const stages: unknown[] = [];
    const chatCtx = llm.ChatContext.empty();
    chatCtx.addMessage({ role: "user", content: "words" });
    const chunks: string[] = [];
    const stream = new HomeLLM({ intake: t.intake, onStage: (stage, fields) => { if (stage === "voice_reply") stages.push(fields); } }).chat({ chatCtx });
    for await (const chunk of stream) if (chunk.delta?.content) chunks.push(chunk.delta.content);
    expect(chunks).toEqual([]);
    expect(stages).toEqual([{ room: "device", seq: 1, end: "silent" }]);
  } finally {
    await t.db.close();
  }
});

test("the mouth starts beside the judge and holds at its first delta; after the answer every word comes, in order", async () => {
  let taken = 0;
  const t = await rig(async function* (input) {
    input.mouth?.onRoute("fast");
    for (const word of ["一", "二", "三"]) {
      yield word;
      taken += 1;
    }
  });
  try {
    const said = t.say();
    await settle();
    expect(t.asks()).toBe(1);
    expect(t.inputs).toHaveLength(1);
    expect(t.got).toEqual([]);
    // One delta is held and not the reply: the mouth's turn waits at it.
    expect(taken).toBe(0);
    t.answer.resolve(SPEAKS);
    await said;
    expect(t.got).toEqual(["一", "二", "三"]);
    expect(t.inputs[0]!.signal.aborted).toBe(false);
    // The mouth's turn writes its own row; intake adds none.
    expect(await t.rows("agent_said")).toEqual([]);
    expect(t.wakes).toEqual([{ conv: "device", seq: 1, route: "fast", woken: false }]);
  } finally {
    await t.db.close();
  }
});

test("a low confidence, to_assistant, an error, a timeout, no endpoint and off let the mouth speak, and only its [BRAIN] wakes the brain", async () => {
  const answers: [JudgeAnswer, string?][] = [
    [{ choice: "not_to_assistant", confidence: 0.49, ms: 1 }], [{ choice: "to_assistant", confidence: 0.1, ms: 1 }],
    [{ error: "status 503", ms: 1 }], [{ error: "timeout", ms: 1000 }], [{ error: "no_endpoint", ms: 0 }],
    [{ choice: "not_to_assistant", confidence: 1, ms: 1 }, "off"],
  ];
  for (const [answer, model] of answers) {
    for (const route of ["fast", "brain"] as Route[]) {
      const db = await openDb(":memory:");
      const { judge, asked } = ruled(db, answer, model);
      const t = await rig(async function* (input) { input.mouth?.onRoute(route); yield "好。"; }, { judge });
      try {
        await t.say();
        expect(t.got).toEqual(["好。"]);
        expect(t.thinks).toEqual(route === "brain" ? [1] : []);
        expect(asked()).toBe(model === "off" ? 0 : 1);
      } finally {
        await t.db.close();
        await db.close();
      }
    }
  }
});

test("a held command and an open question ask no model: the mouth speaks and the brain is woken", async () => {
  for (const state of [[HELD], QUESTION]) {
    const db = await openDb(":memory:");
    for (const sql of state) await db.database.run(sql);
    const { judge, asked } = ruled(db, { choice: "not_to_assistant", confidence: 1, ms: 1 });
    const t = await rig(async function* (input) { input.mouth?.onRoute("fast"); yield "好。"; }, { judge });
    try {
      await t.say();
      expect(t.got).toEqual(["好。"]);
      expect(t.thinks).toEqual([1]);
      expect(asked()).toBe(0);
    } finally {
      await t.db.close();
      await db.close();
    }
  }
});

test("a first attempt that failed before the answer: silence drops the failure, and to_assistant runs the retry without a second question", async () => {
  for (const decision of [SILENT, SPEAKS]) {
    const t = await rig(async function* (input, attempt) {
      if (attempt === 1) {
        if (decision.silent) input.mouth?.onRoute("brain");
        throw new Error("model call failed");
      }
      yield "好。";
    });
    try {
      const said = t.say();
      await settle();
      expect(t.failures).toEqual([]);
      expect(t.inputs).toHaveLength(1);
      t.answer.resolve(decision);
      await said;
      expect(t.got).toEqual([decision.silent ? "[SILENT]" : "好。"]);
      expect(t.inputs).toHaveLength(decision.silent ? 1 : 2);
      expect(t.failures).toEqual(decision.silent ? [] : ["failed"]);
      expect(await t.rows("turn_failed")).toHaveLength(decision.silent ? 0 : 1);
      expect(t.thinks).toEqual([]);
      expect(t.asks()).toBe(1);
    } finally {
      await t.db.close();
    }
  }
});

test("a judge that throws fails the first attempt: its mouth is aborted, its mark dropped, one turn_failed row, and the retry speaks with no second question", async () => {
  for (const mouthFails of [false, true]) {
    const t = await rig(async function* (input, attempt) {
      if (attempt === 1) {
        input.mouth?.onRoute("brain");
        if (mouthFails) throw new Error("model call failed");
        yield "never";
      }
      input.mouth?.onRoute("fast");
      yield "好。";
    });
    try {
      const said = t.say();
      await settle();
      t.answer.reject(new Error("the store broke"));
      await said;
      await settle();
      expect(t.got).toEqual(["好。"]);
      expect(t.inputs.map((input) => input.signal.aborted)).toEqual([true, false]);
      expect(await t.rows("turn_failed")).toEqual([{ reply_to: 1, message: "the store broke" }]);
      expect(await t.rows("agent_said")).toEqual([]);
      expect(t.asks()).toBe(1);
      expect(t.thinks).toEqual([]);
    } finally {
      await t.db.close();
    }
  }
});

test("the owner's next words before the answer: the cut row and nobody woken, whatever the judge says then; after to_assistant the marked [BRAIN] wakes", async () => {
  for (const when of ["before a silent answer", "before to_assistant", "after to_assistant"] as const) {
    const t = await rig(async function* (input) {
      if (input.text === "next") {
        yield "嗯。";
        return;
      }
      input.mouth?.onRoute("brain");
      yield "好，我";
      await aborted(input.signal);
    });
    try {
      const said = t.say();
      await settle();
      if (when === "after to_assistant") {
        t.answer.resolve(SPEAKS);
        await settle();
      }
      const next = t.say("next");
      t.answer.resolve(when === "before a silent answer" ? SILENT : SPEAKS);
      await said;
      const after = when === "after to_assistant";
      // The next message has the same scripted answer, so its rows are left out.
      expect((await t.rows("agent_said")).filter((row) => row.reply_to === 1)).toEqual([
        { reply_to: 1, full: after ? "好，我" : "", heard: "", interrupted: true, mind: "mouth", ...(after ? { route: "brain" } : {}) },
      ]);
      expect(t.thinks).toEqual(after ? [1] : []);
      expect(t.failures).toEqual(["cut"]);
      expect(t.wakes[0]).toEqual({ conv: "device", seq: 1, route: after ? "brain" : "none", woken: after });
      expect(t.inputs[0]!.signal.aborted).toBe(true);
      await next;
    } finally {
      await t.db.close();
    }
  }
});

test("a judge that hears the voice comes first and its tone goes to the mouth; silence starts no mouth; any other judge gives none", async () => {
  const tone: VoiceTone = { label: "tired", confidence: 0.8 };
  const audio = new Int16Array([1, 2, 3]);
  for (const model of ["google/gemini-decision-1", "typesafe/jev-1.16"]) {
    for (const choice of ["to_assistant", "not_to_assistant"]) {
      const db = await openDb(":memory:");
      const answer = Promise.withResolvers<JudgeAnswer>();
      const hears = model.startsWith("google/");
      const judge = createBrainJudge({ database: db.database, model: () => model, onStage: () => {}, ask: () => answer.promise });
      const t = await rig(async function* () { yield "好。"; }, { judge });
      try {
        const said = t.say("words", "device", { audio });
        await settle();
        expect(t.inputs).toHaveLength(hears ? 0 : 1);
        answer.resolve({ choice, confidence: 1, ms: 1, ...(hears ? { tone } : {}) });
        await said;
        const silent = choice === "not_to_assistant";
        expect(t.got).toEqual([silent ? "[SILENT]" : "好。"]);
        expect(t.inputs.map((input) => input.tone)).toEqual(hears ? silent ? [] : [tone] : [undefined]);
        expect(await t.rows("agent_said")).toEqual(silent ? [SILENT_ROW] : []);
      } finally {
        await t.db.close();
        await db.close();
      }
    }
  }
});

test("voice with one mind, Telegram, chat and a thread ask no judge, and neither does a wake turn on device", async () => {
  for (const [conv, oneMind] of [["device", true], ["page", true], ["telegram", false], ["chat", false], ["thread:3", false]] as [Conv, boolean][]) {
    const t = await rig(async function* () { yield "好。"; }, { oneMind: () => oneMind });
    try {
      await t.say("words", conv);
      expect([conv, t.got, t.asks()]).toEqual([conv, ["好。"], 0]);
    } finally {
      await t.db.close();
    }
  }
  const t = await rig(async function* () { yield "报告写好了。"; });
  try {
    const told: string[] = [];
    t.intake.wakeThrough({ runWake: async (_conv, _rows, talk) => { for await (const delta of talk(1, "[wake]", () => {})) told.push(delta); }, onOwnerIdle: async () => {} });
    await t.intake.wake("device", ["row"]);
    await settle();
    expect(told).toEqual(["报告写好了。"]);
    expect(t.asks()).toBe(0);
  } finally {
    await t.db.close();
  }
});
