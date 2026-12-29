// Purpose: on voice with two minds the mouth's mark, a held command, an open question or a failed mouth wakes the brain, a cut keeps what was known, a retry's marker is never spoken, and the mouth is told what its brain works on (k-mouthroute-1).
import { beforeAll, expect, test } from "bun:test";
import { initializeLogger, llm } from "@livekit/agents";
import { HomeLLM } from "../channels/voice/home-llm";
import { openDb } from "../db/open";
import type { Route } from "../controller/mouth-route";
import type { BrainState } from "../controller/mouth-view";
import type { TurnInput } from "../controller/turn";
import { createBrainJudge } from "./brain-judge";
import { createIntake, type IntakeDeps } from "./intake";
import { createJournal } from "./journal";

beforeAll(() => { initializeLogger({ pretty: false, level: "silent" }); });

type Db = Awaited<ReturnType<typeof openDb>>;

const drain = async (stream: AsyncIterable<string>): Promise<string> => {
  let said = "";
  for await (const delta of stream) said += delta;
  return said;
};

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

const aborted = (signal: AbortSignal) => new Promise<void>((resolve) => {
  if (signal.aborted) resolve();
  else signal.addEventListener("abort", () => resolve(), { once: true });
});

/** Intake with a scripted mouth and the think rows and `brain_wake` lines it gives. */
const rig = (db: Db, mouth: (input: TurnInput) => AsyncIterable<string>, judge: IntakeDeps["judge"]) => {
  const thinks: number[] = [];
  const wakes: unknown[] = [];
  const intake = createIntake({
    journal: createJournal(db.database), talk: mouth, judge,
    think: async (_conv, seq) => { thinks.push(seq); },
    onStage: (stage, fields) => { if (stage === "brain_wake") wakes.push(fields); },
  });
  return { intake, thinks, wakes };
};

/** The real judge with its model off, or with an answer of JEV. */
const judgeOf = (db: Db, choice?: "to_assistant" | "not_to_assistant") => {
  let asked = 0;
  const judge = createBrainJudge({
    database: db.database, model: () => (choice === undefined ? "off" : "scripted"), onStage: () => {},
    ask: async () => { asked += 1; return { choice: choice ?? "to_assistant", confidence: 1, ms: 1 }; },
  });
  return { judge, asked: () => asked };
};

const ROUTES: Route[] = ["silent", "fast", "brain", "none"];
const reply = (route: Route) => async function* (input: TurnInput): AsyncIterable<string> {
  input.mouth?.onRoute(route);
  yield route === "silent" ? "[SILENT]" : "好。";
};

test("with the judge off only the mark [BRAIN] wakes the brain, a held command or an open question wakes it for any mark, and JEV is never asked", async () => {
  const states: { name: string; sql: string[] }[] = [
    { name: "none", sql: [] },
    { name: "held", sql: ["INSERT INTO ha_held_commands (conv, verb, args, candidates, offered_seq) VALUES ('device', 'cancel', '{}', '[]', 5)"] },
    { name: "question", sql: [
      "INSERT INTO ha_tasks (id, project, request_key, objective, constraints, acceptance, state, conv, created_at) VALUES ('t1', 'p', 'k1', 'o', '[]', '[]', 'waiting_user', 'device', 1)",
      "INSERT INTO ha_requests (id, task, kind, task_revision, input_redacted, action_digest, spoken_prompt, status, expires_at, created_at) VALUES ('r1', 't1', 'question', 1, '[]', 'd', 'Which one?', 'pending', 9, 1)",
    ] },
  ];
  for (const { name, sql } of states) {
    for (const route of ROUTES) {
      const db = await openDb(":memory:");
      try {
        for (const statement of sql) await db.database.run(statement);
        const { judge, asked } = judgeOf(db);
        const r = rig(db, reply(route), judge);
        await drain(r.intake.owner("device", "words"));
        const woken = name !== "none" || route === "brain";
        expect([name, route, r.thinks]).toEqual([name, route, woken ? [1] : []]);
        expect(r.wakes).toEqual([{ conv: "device", seq: 1, route, woken }]);
        expect(asked()).toBe(0);
      } finally {
        await db.close();
      }
    }
  }
});

test("to_assistant leaves every mark to the mouth, and not_to_assistant is silent and wakes nobody for any mark (k-gate-1)", async () => {
  for (const choice of ["to_assistant", "not_to_assistant"] as const) {
    for (const route of ROUTES) {
      const db = await openDb(":memory:");
      try {
        const { judge, asked } = judgeOf(db, choice);
        const r = rig(db, reply(route), judge);
        const silent = choice === "not_to_assistant";
        expect(await drain(r.intake.owner("page", "words"))).toBe(silent || route === "silent" ? "[SILENT]" : "好。");
        const woken = !silent && route === "brain";
        expect([choice, route, r.thinks]).toEqual([choice, route, woken ? [1] : []]);
        expect(r.wakes).toEqual([{ conv: "page", seq: 1, route: silent ? "silent" : route, woken }]);
        expect(asked()).toBe(1);
      } finally {
        await db.close();
      }
    }
  }
});

test("a cut before the mark wakes nobody; a cut after [BRAIN] wakes the brain and its row keeps the route", async () => {
  for (const marked of [false, true]) {
    const db = await openDb(":memory:");
    try {
      const r = rig(db, async function* (input) {
        if (marked) {
          input.mouth?.onRoute("brain");
          yield "好，我";
        }
        await aborted(input.signal);
      }, judgeOf(db).judge);
      const answer = drain(r.intake.owner("device", "words"));
      await tick();
      await r.intake.abort("device");
      expect(await answer).toBe(marked ? "好，我" : "");
      expect(r.thinks).toEqual(marked ? [1] : []);
      expect(r.wakes).toEqual([{ conv: "device", seq: 1, route: marked ? "brain" : "none", woken: marked }]);
      const row = await db.database.get<{ payload: string }>("SELECT payload FROM ha_events WHERE kind = 'agent_said'");
      expect(JSON.parse(row!.payload)).toEqual({ reply_to: 1, full: marked ? "好，我" : "", heard: "", interrupted: true, mind: "mouth", ...(marked ? { route: "brain" } : {}) });
    } finally {
      await db.close();
    }
  }
});

test("a mouth that fails its last attempt wakes the brain, one that answers on its second does not, and a mark of the first attempt stays", async () => {
  const cases: { failures: number; first?: Route; route: Route; woken: boolean }[] = [
    { failures: 2, route: "none", woken: true },
    { failures: 1, route: "fast", woken: false },
    { failures: 1, first: "brain", route: "fast", woken: true },
  ];
  for (const { failures, first, route, woken } of cases) {
    const db = await openDb(":memory:");
    try {
      let attempts = 0;
      const r = rig(db, async function* (input) {
        attempts += 1;
        if (attempts <= failures) {
          if (first !== undefined) input.mouth?.onRoute(first);
          throw new Error("model call failed");
        }
        input.mouth?.onRoute("fast");
        yield "好。";
      }, judgeOf(db).judge);
      const answer = drain(r.intake.owner("device", "words"));
      if (failures === 2) await expect(answer).rejects.toThrow("model call failed");
      else expect(await answer).toBe("好。");
      expect(r.thinks).toEqual(woken ? [1] : []);
      expect(r.wakes).toEqual([{ conv: "device", seq: 1, route, woken }]);
    } finally {
      await db.close();
    }
  }
});

test("a cut or failed second attempt does not keep the route of the first, and the wake the first decided stays", async () => {
  for (const end of ["cut", "failed"] as const) {
    for (const first of ["fast", "brain"] as const) {
      const db = await openDb(":memory:");
      try {
        let attempts = 0;
        const r = rig(db, async function* (input) {
          attempts += 1;
          if (attempts === 1) input.mouth?.onRoute(first);
          if (attempts === 1 || end === "failed") throw new Error("model call failed");
          await aborted(input.signal);
        }, judgeOf(db).judge);
        const answer = drain(r.intake.owner("device", "words")).catch(() => "failed");
        await tick();
        await r.intake.abort("device");
        await answer;
        const woken = first === "brain" || end === "failed";
        expect(r.wakes).toEqual([{ conv: "device", seq: 1, route: "none", woken }]);
        expect(r.thinks).toEqual(woken ? [1] : []);
        const row = await db.database.get<{ payload: string }>("SELECT payload FROM ha_events WHERE kind = 'agent_said'");
        if (end === "cut") expect(JSON.parse(row!.payload)).toEqual({ reply_to: 1, full: "", heard: "", interrupted: true, mind: "mouth" });
      } finally {
        await db.close();
      }
    }
  }
});

test("a first attempt that spoke and failed, then a silent or a spoken retry: speech gets the words and never the marker", async () => {
  // Purpose: the real voice stream reads each attempt as a reply of its own; one filter over both read the retry's [SILENT] as words.
  for (const [retry, spoken] of [["[SILENT]", ["好的，"]], ["我在。", ["好的，", "我在。"]]] as const) {
    const db = await openDb(":memory:");
    try {
      let attempts = 0;
      const { intake } = rig(db, async function* () {
        attempts += 1;
        yield attempts === 1 ? "好的，" : retry;
        if (attempts === 1) throw new Error("the stream broke");
      }, judgeOf(db).judge);
      const chatCtx = llm.ChatContext.empty();
      chatCtx.addMessage({ role: "user", content: "words" });
      const chunks: string[] = [];
      for await (const chunk of new HomeLLM({ intake }).chat({ chatCtx })) if (chunk.delta?.content) chunks.push(chunk.delta.content);
      expect(chunks).toEqual([...spoken]);
      expect(attempts).toBe(2);
    } finally {
      await db.close();
    }
  }
});

test("with one mind, a first attempt that spoke and failed, then a silent retry: speech gets the words and never the marker", async () => {
  // Purpose: the pump runs ahead of the voice stream, so the failure must reach the stream behind the words it has not read yet, not before them.
  const db = await openDb(":memory:");
  try {
    let attempts = 0;
    const intake = createIntake({
      journal: createJournal(db.database), oneMind: () => true,
      talk: async function* () {
        attempts += 1;
        yield attempts === 1 ? "好的，" : "[SILENT]";
        if (attempts === 1) throw new Error("the stream broke");
      },
    });
    const chatCtx = llm.ChatContext.empty();
    chatCtx.addMessage({ role: "user", content: "words" });
    const chunks: string[] = [];
    for await (const chunk of new HomeLLM({ intake }).chat({ chatCtx })) if (chunk.delta?.content) chunks.push(chunk.delta.content);
    expect(chunks).toEqual(["好的，"]);
    expect(attempts).toBe(2);
  } finally {
    await db.close();
  }
});

test("telegram and voice with one mind log no brain_wake line", async () => {
  const db = await openDb(":memory:");
  try {
    const wakes: unknown[] = [];
    let one = false;
    const intake = createIntake({
      journal: createJournal(db.database), oneMind: () => one, talk: async function* () { yield "好。"; },
      onStage: (stage) => { if (stage === "brain_wake") wakes.push(stage); },
    });
    await drain(intake.owner("telegram", "words"));
    one = true;
    await drain(intake.owner("device", "words"));
    expect(wakes).toEqual([]);
  } finally {
    await db.close();
  }
});

test("the mouth is told the words its brain works on, the words that wait, when the text has ended, and nothing once the turn is over", async () => {
  // Purpose: BrainState comes from the think rows of the running wake turn and is gone with it; a silent end is not an answer.
  for (const words of ["明天有雨。", "[SILENT]"]) {
    const db = await openDb(":memory:");
    try {
      const told: [string, BrainState | undefined][] = [];
      let clock = 1000;
      let think = () => {};
      const thought = new Promise<void>((resolve) => { think = resolve; });
      let speak = () => {};
      const spoken = new Promise<void>((resolve) => { speak = resolve; });
      let turns = 0;
      const intake: ReturnType<typeof createIntake> = createIntake({
        journal: createJournal(db.database), now: () => clock, setTimer: () => 0, clearTimer: () => {},
        talk: async function* (input) {
          if (input.mouth === undefined) {
            if (turns > 1) return;
            await thought;
            yield words;
            return;
          }
          told.push([input.text, input.mouth.brain]);
          input.mouth.onRoute(input.text.startsWith("ask") ? "brain" : "silent");
          yield "[SILENT]";
        },
        think: (conv, seq) => intake.wake(conv, [`think-${seq}`]),
      });
      intake.wakeThrough({
        runWake: async (_conv, _rows, talk) => {
          turns += 1;
          await drain(talk(100, "[wake]", () => {}));
          if (turns === 1) await spoken;
        },
        onOwnerIdle: async () => {},
      });
      await drain(intake.owner("device", "ask weather"));
      clock = 5000;
      await drain(intake.owner("device", "ask music"));
      await drain(intake.owner("device", "how is it going"));
      think();
      await tick();
      await drain(intake.owner("device", "and now"));
      speak();
      await tick();
      await drain(intake.owner("device", "later"));
      const running = { since: 1000, words: ["ask weather"], finished: false };
      expect(told).toEqual([
        ["ask weather", undefined],
        ["ask music", { ...running, queued: [] }],
        ["how is it going", { ...running, queued: ["ask music"] }],
        ["and now", { ...running, finished: words !== "[SILENT]", queued: ["ask music"] }],
        ["later", undefined],
      ]);
    } finally {
      await db.close();
    }
  }
});
