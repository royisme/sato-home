// The question bridge (s-ask-2) against an in-memory database and a fake handle: one row per
// question, the rate cap, the routine rule, the tap that claims a row once, and the expiry that
// cancels the question instead of parking the task. Caller: `bun test`. No executor, no network.

import { expect, test } from "bun:test";
import type { TaskHandle } from "../executor/types";
import { openDb } from "../db/open";
import type { QuietHours } from "../reach/quiet";
import { createNotifier } from "../reach/notify";
import type { StartedVia } from "../types";
import { Approvals } from "./approvals";
import { type QuestionCard, questionDigest, Questions } from "./questions";
import { createTaskRound } from "./task-round";
import { SqliteTaskController } from "./tasks";

const ROOT = "/tmp";
const QUIET: QuietHours = { start: "23:00", end: "08:00", timeZone: "America/Toronto" };

/** 2026-11-05 19:00Z is 14:00 in Toronto: outside quiet hours. */
const START = Date.parse("2026-11-05T19:00:00Z");
const TWO_HOURS = 2 * 60 * 60 * 1000;

const setup = async () => {
  const db = await openDb(":memory:");
  const clock = { now: START };
  const handles = new Map<string, TaskHandle>();
  /** What the host asked of the executor, in order: answers, choices, steers. */
  const calls: string[] = [];
  const handle: TaskHandle = {
    events: (async function* () {})(),
    steer: async () => {},
    cancel: async () => {},
    answer: (requestId, decision) => {
      calls.push(`answer ${requestId} ${decision}`);
    },
    choose: (requestId, value) => {
      calls.push(`choose ${requestId} ${value}`);
      return true;
    },
    sessionId: undefined,
  };
  const controller = new SqliteTaskController({
    database: db.database,
    root: ROOT,
    now: () => clock.now,
    launch: async () => {},
    handles,
  });
  // One expiry sweep for both bridges: a question that runs out cancels itself through the
  // handle the registry holds (s-ask-2).
  const approvals = new Approvals({
    database: db.database,
    now: () => clock.now,
    quiet: QUIET,
    approvalMinutes: 120,
    onQuestionExpired: (requestId, taskId) => handles.get(taskId)?.choose?.(requestId, undefined),
  });
  const questions = new Questions({
    database: db.database,
    now: () => clock.now,
    quiet: QUIET,
    handles,
    // The notification rows: an answered question's row is acknowledged (s-ask-3).
    notifier: createNotifier({ database: db.database, now: () => clock.now, quiet: QUIET }),
  });
  /** The cards the phone would have received. */
  const cards: QuestionCard[] = [];
  questions.through(async (card) => {
    cards.push(card);
    return true;
  });

  /** A task the executor has started: `running`, revision 2, its handle registered. */
  const startTask = async (startedVia?: StartedVia) => {
    const result = await controller.start({
      requestKey: `session-1:call-${crypto.randomUUID()}`,
      objective: "fix the failing check",
      constraints: [],
      acceptance: [],
      ...(startedVia === undefined ? {} : { startedVia }),
    });
    if ("refused" in result) throw new Error(result.refused);
    await controller.record(result.taskId, { type: "init", sessionId: "session-1" });
    handles.set(result.taskId, handle);
    return result.taskId;
  };

  /** One question as the executor asks it, recorded and then registered. */
  const ask = async (
    taskId: string,
    requestId = "q-1",
    question = "Which database should I use?",
    options = ["SQLite", "DuckDB"],
  ) => {
    const event = { type: "question" as const, requestId, question, options };
    await controller.record(taskId, event);
    await questions.register(taskId, event, { handle });
  };

  /**
   * The task round's question branch (s-ask-3): the bridge's row, the card and the voice line
   * beside it — the notification row the contact speaks.
   */
  const askWithLine = async (
    taskId: string,
    requestId = "q-1",
    question = "Which database should I use?",
    options = ["SQLite", "DuckDB"],
  ) => {
    const event = { type: "question" as const, requestId, question, options };
    await controller.record(taskId, event);
    const asked = await questions.register(taskId, event, { handle });
    if (asked !== undefined) await controller.notify(taskId, "question", asked, requestId);
    return asked;
  };

  const taskRow = (taskId: string) =>
    db.database.get<{ state: string; revision: number }>("SELECT state, revision FROM ha_tasks WHERE id = ?", taskId);
  const requestRow = (requestId: string) =>
    db.database.get<{
      id: string; task: string; kind: string; task_revision: number; tool: string | null;
      input_redacted: string | null; action_digest: string; spoken_prompt: string; status: string;
      expires_at: number; created_at: number; answered_at: number | null; answered_via: string | null;
      heard_text: string | null;
    }>("SELECT * FROM ha_requests WHERE id = ?", requestId);

  return { db, clock, controller, approvals, questions, handles, calls, cards, startTask, ask, askWithLine, taskRow, requestRow };
};

type Setup = Awaited<ReturnType<typeof setup>>;

/** Six answered question rows within the hour, as an executor that kept asking would have left. */
const seedHour = async (s: Setup, taskId: string) => {
  for (let index = 0; index < 6; index += 1) {
    await s.db.database.run(
      `INSERT INTO ha_requests
        (id, task, kind, task_revision, tool, input_redacted, action_digest, spoken_prompt,
         status, expires_at, created_at, answered_at, answered_via)
       VALUES (?, ?, 'question', 3, NULL, '[]', ?, ?, 'answered', ?, ?, ?, 'policy')`,
      `seed-${index}`, taskId, "0".repeat(64), "seeded", s.clock.now + TWO_HOURS,
      s.clock.now - 60_000, s.clock.now - 60_000,
    );
  }
};

test("a question writes one row, parks the task in waiting_user and sends one card", async () => {
  const s = await setup();
  const taskId = await s.startTask();
  await s.ask(taskId, "q-1", "Which database should I use?", ["SQLite", "DuckDB"]);

  expect(await s.requestRow("q-1")).toMatchObject({
    task: taskId,
    kind: "question",
    task_revision: 3,
    tool: null,
    input_redacted: '["SQLite","DuckDB"]',
    action_digest: questionDigest("Which database should I use?", ["SQLite", "DuckDB"], 3),
    spoken_prompt: "Which database should I use?",
    status: "pending",
    expires_at: s.clock.now + TWO_HOURS,
    answered_at: null,
    answered_via: null,
    heard_text: null,
  });
  expect(await s.taskRow(taskId)).toEqual({ state: "waiting_user", revision: 3 });
  // One card, everything the buttons are bound to; no notification row — the card is the delivery.
  expect(s.cards).toEqual([
    {
      requestId: "q-1", taskId, revision: 3,
      digest: questionDigest("Which database should I use?", ["SQLite", "DuckDB"], 3),
      question: "Which database should I use?", options: ["SQLite", "DuckDB"],
      expiresAt: s.clock.now + TWO_HOURS,
    },
  ]);
  expect(await s.db.database.all("SELECT * FROM ha_notifications")).toEqual([]);
  expect(s.calls).toEqual([]);
});

test("a question asked at 23:10 expires at 10:00 and its card still goes out at once", async () => {
  const s = await setup();
  const taskId = await s.startTask();
  // 2026-11-06T04:10:00Z: 23:10 EST — quiet hours, and the card is sent anyway.
  s.clock.now = Date.parse("2026-11-06T04:10:00Z");
  await s.ask(taskId);

  expect((await s.requestRow("q-1"))?.expires_at).toBe(Date.parse("2026-11-06T15:00:00Z"));
  expect(s.cards).toHaveLength(1);
});

test("the seventh question within an hour is not shown and cancels itself at once", async () => {
  const s = await setup();
  const taskId = await s.startTask();
  await seedHour(s, taskId);
  await s.ask(taskId, "q-7");

  expect(s.cards).toEqual([]);
  expect(s.calls).toEqual(["choose q-7 undefined"]);
  expect(await s.requestRow("q-7")).toMatchObject({
    status: "answered", answered_via: "policy", answered_at: s.clock.now, heard_text: null,
  });
  expect(await s.taskRow(taskId)).toMatchObject({ state: "running" });
});

test("a routine task's question is answered by policy at once, with no card", async () => {
  const s = await setup();
  const taskId = await s.startTask("routine");
  await s.ask(taskId);

  expect(s.cards).toEqual([]);
  expect(s.calls).toEqual(["choose q-1 undefined"]);
  expect(await s.requestRow("q-1")).toMatchObject({
    status: "answered", answered_via: "policy", answered_at: s.clock.now, heard_text: null,
  });
  expect(await s.taskRow(taskId)).toMatchObject({ state: "running" });
});

// Purpose: a wake-started task's question is answered by policy, like a routine-started one's.
test("a wake task's question is answered by policy at once, with no card", async () => {
  const s = await setup();
  const taskId = await s.startTask("wake");
  await s.ask(taskId);

  expect(s.cards).toEqual([]);
  expect(s.calls).toEqual(["choose q-1 undefined"]);
  expect(await s.requestRow("q-1")).toMatchObject({
    status: "answered", answered_via: "policy", answered_at: s.clock.now, heard_text: null,
  });
  expect(await s.taskRow(taskId)).toMatchObject({ state: "running" });
});

test("a tap claims the row once, answers the executor and returns the task to running", async () => {
  const s = await setup();
  const taskId = await s.startTask();
  await s.ask(taskId);
  const digest = questionDigest("Which database should I use?", ["SQLite", "DuckDB"], 3);

  // The row's own option, revision and digest; anything else is refused.
  expect(await s.questions.answer("q-1", "PostgreSQL", 3, digest, "telegram")).toEqual({ rejected: "stale" });
  expect(await s.questions.answer("q-1", "SQLite", 2, digest, "telegram")).toEqual({ rejected: "stale" });
  expect(s.calls).toEqual([]);

  expect(await s.questions.answer("q-1", "SQLite", 3, digest, "telegram")).toBe("answered");
  expect(await s.requestRow("q-1")).toMatchObject({
    status: "answered", answered_at: s.clock.now, answered_via: "telegram", heard_text: "SQLite",
  });
  expect(await s.taskRow(taskId)).toMatchObject({ state: "running" });
  expect(s.calls).toEqual(["choose q-1 SQLite"]);

  // The row is claimed: a second tap answers nothing and reaches no handle.
  expect(await s.questions.answer("q-1", "DuckDB", 3, digest, "telegram")).toEqual({ rejected: "stale" });
  expect(s.calls).toEqual(["choose q-1 SQLite"]);
});

test("text claims a question once, records the words, resumes the task and refuses a later tap", async () => {
  const s = await setup();
  try {
    const taskId = await s.startTask();
    await s.askWithLine(taskId);
    const words = `use another database ${"字".repeat(210)}`;
    expect(await s.questions.answerText(taskId, words, "telegram")).toBe("answered");
    expect(await s.questions.answerText(taskId, "DuckDB", "voice")).toEqual({ rejected: "none" });
    expect(await s.requestRow("q-1")).toMatchObject({
      status: "answered", answered_at: s.clock.now, answered_via: "telegram", heard_text: words,
    });
    expect(await s.taskRow(taskId)).toEqual({ state: "running", revision: 4 });
    expect(await s.db.database.get("SELECT last_evidence_text, last_evidence_at FROM ha_tasks WHERE id = ?", taskId))
      .toEqual({ last_evidence_text: `question answered: ${words.slice(0, 200)}`, last_evidence_at: s.clock.now });
    expect(s.calls).toEqual([`choose q-1 ${words}`]);
    expect(await s.db.database.all("SELECT status FROM ha_notifications")).toEqual([{ status: "acknowledged" }]);
    const card = s.cards[0]!;
    expect(await s.questions.answer(card.requestId, "SQLite", card.revision, card.digest, "telegram"))
      .toEqual({ rejected: "stale" });
    expect(s.calls).toHaveLength(1);
  } finally {
    await s.db.close();
  }
});

test("text refuses an expired question or an executor without choose and leaves the row pending", async () => {
  const s = await setup();
  try {
    const taskId = await s.startTask();
    await s.ask(taskId);
    s.clock.now += TWO_HOURS;
    expect(await s.questions.answerText(taskId, "another choice", "telegram")).toEqual({ rejected: "expired" });
    s.clock.now -= TWO_HOURS;
    s.handles.set(taskId, { ...s.handles.get(taskId)!, choose: undefined });
    expect(await s.questions.answerText(taskId, "another choice", "telegram")).toEqual({ rejected: "no_text_answer" });
    expect(await s.requestRow("q-1")).toMatchObject({ status: "pending", answered_via: null, heard_text: null });
    expect(await s.taskRow(taskId)).toEqual({ state: "waiting_user", revision: 3 });
    expect(s.calls).toEqual([]);
  } finally {
    await s.db.close();
  }
});

// Purpose: words for a question whose task has no live handle are refused and leave the row pending, instead of claiming it and parking the task as delivery uncertain (evo-review-fixes).
test("text refuses a question whose task has no live handle and leaves the row pending", async () => {
  const s = await setup();
  try {
    const taskId = await s.startTask();
    await s.ask(taskId);
    s.handles.delete(taskId);
    expect(await s.questions.answerText(taskId, "another choice", "telegram")).toEqual({ rejected: "no_text_answer" });
    expect(await s.requestRow("q-1")).toMatchObject({ status: "pending", answered_via: null, heard_text: null });
    expect(await s.taskRow(taskId)).toEqual({ state: "waiting_user", revision: 3 });
  } finally {
    await s.db.close();
  }
});

test("an expired question cancels itself and the task runs on, with no approval notice", async () => {
  const s = await setup();
  const taskId = await s.startTask();
  await s.ask(taskId);

  s.clock.now += TWO_HOURS + 1;
  // The question is not the approval's expiry: nothing is returned for the owner to hear.
  expect(await s.approvals.expireDue(s.clock.now)).toEqual([]);
  expect(await s.requestRow("q-1")).toMatchObject({ status: "expired", answered_at: s.clock.now });
  expect(await s.taskRow(taskId)).toMatchObject({ state: "running" });
  expect(s.calls).toEqual(["choose q-1 undefined"]);
  expect(await s.db.database.all("SELECT * FROM ha_notifications")).toEqual([]);
});

test("the controller's answer refuses a question row, whatever the decision", async () => {
  const s = await setup();
  const taskId = await s.startTask();
  await s.ask(taskId);
  const digest = questionDigest("Which database should I use?", ["SQLite", "DuckDB"], 3);

  expect(await s.controller.answer("q-1", "allow", 3, digest, { via: "page" })).toEqual({ rejected: "stale" });
  expect(await s.controller.answer("q-1", "deny", 3, digest, { via: "voice", heardText: "不行" })).toEqual({ rejected: "stale" });
  expect(await s.requestRow("q-1")).toMatchObject({ status: "pending", answered_via: null, heard_text: null });
  expect(await s.taskRow(taskId)).toMatchObject({ state: "waiting_user" });
  expect(s.calls).toEqual([]);
});

test("the task round's question branch parks the task and sends the card", async () => {
  const s = await setup();
  const taskId = await s.startTask();
  const round = createTaskRound(
    {
      database: s.db.database, controller: s.controller, approvals: s.approvals, questions: s.questions,
      now: () => s.clock.now,
    },
    { taskId, handle: s.handles.get(taskId)!, model: undefined, progress: () => {}, lookAtCap: async () => false },
  );
  const event = { type: "question" as const, requestId: "q-1", question: "Deploy now?", options: ["now", "later"] };

  expect(await round(event)).toEqual({ kind: "continue" });
  await s.controller.record(taskId, { type: "progress", text: "recorded after" });
  expect(await s.taskRow(taskId)).toMatchObject({ state: "waiting_user" });
  expect(s.cards).toHaveLength(1);
  expect((await s.db.database.all<{ kind: string }>("SELECT kind FROM ha_task_events WHERE task = ?", taskId))
    .map((row) => row.kind)).toEqual(["created", "init", "question", "progress"]);
});

// ---- s-ask-3: the question is spoken beside the card, and an answer silences it ----

test("a question's voice line is a notification row of kind question, beside the card", async () => {
  const s = await setup();
  const taskId = await s.startTask();
  expect(await s.askWithLine(taskId)).toBe("Which database should I use?");

  // One card and one notification row, both bound to the question's request.
  expect(s.cards).toHaveLength(1);
  const rows = await s.db.database.all<{ kind: string; payload: string }>(
    "SELECT kind, payload FROM ha_notifications",
  );
  expect(rows).toHaveLength(1);
  expect(rows[0]!.kind).toBe("question");
  expect(JSON.parse(rows[0]!.payload)).toMatchObject({
    taskId,
    kind: "question",
    requestId: "q-1",
    text: "Which database should I use?",
  });
});

test("an answered question's row is acknowledged: nothing is left to say about it", async () => {
  const s = await setup();
  const taskId = await s.startTask();
  await s.askWithLine(taskId);
  const digest = questionDigest("Which database should I use?", ["SQLite", "DuckDB"], 3);

  expect(await s.questions.answer("q-1", "SQLite", 3, digest, "telegram")).toBe("answered");
  // The row is acknowledged, so the contact never says the question again.
  expect(await s.db.database.all<{ status: string }>("SELECT status FROM ha_notifications")).toEqual([
    { status: "acknowledged" },
  ]);
});

test("a question answered by policy has no row to say anything about", async () => {
  const s = await setup();
  const taskId = await s.startTask("routine");
  // A routine task's question is answered by policy at once: there is nothing to say.
  expect(await s.askWithLine(taskId)).toBeUndefined();
  expect(await s.db.database.all("SELECT * FROM ha_notifications")).toEqual([]);
});

test("a tap and text racing for one question commit and dispatch exactly one answer", async () => {
  const s = await setup();
  const taskId = await s.startTask();
  await s.ask(taskId);
  const { requestId, revision, digest } = s.cards[0]!;
  const results = await Promise.all([
    s.questions.answer(requestId, "SQLite", revision, digest, "telegram"),
    s.questions.answerText(taskId, "DuckDB", "voice"),
  ]);
  expect(results.filter((result) => result === "answered")).toHaveLength(1);
  expect(s.calls).toEqual([`choose q-1 ${(await s.requestRow(requestId))?.heard_text}`]);
  expect(await s.taskRow(taskId)).toEqual({ state: "running", revision: revision + 1 });
  await s.db.close();
});

test("later questions and approvals cannot displace the pending question or approve through it", async () => {
  const s = await setup();
  const taskId = await s.startTask();
  await s.ask(taskId);
  await s.ask(taskId, "second");
  const approval = { type: "approval_request" as const, requestId: "a", tool: "Bash", input: { command: "bun test" } };
  await s.approvals.register(taskId, approval, { handle: s.handles.get(taskId)! });
  expect(await s.taskRow(taskId)).toEqual({ state: "waiting_user", revision: 3 });
  expect(await s.requestRow("second")).toMatchObject({ status: "answered", answered_via: "policy" });
  expect(await s.requestRow("a")).toMatchObject({ status: "denied", answered_via: "policy" });
  expect(s.calls).toEqual(["choose second undefined", "answer a deny"]);
  expect(s.cards).toHaveLength(1);
  expect(await s.controller.requests()).toEqual([]);
  expect(await s.questions.answerText(taskId, "DuckDB", "voice")).toBe("answered");
  await s.db.close();
});

test("an approval keeps its revision, refuses a question claim and suppresses a later question", async () => {
  const s = await setup();
  const taskId = await s.startTask();
  await s.approvals.register(taskId, { type: "approval_request", requestId: "a", tool: "Read", input: {} },
    { handle: s.handles.get(taskId)! });
  await s.ask(taskId);
  const approval = (await s.requestRow("a"))!;
  expect(await s.questions.answer("a", "allow", 3, approval.action_digest, "telegram")).toEqual({ rejected: "unknown" });
  expect(await s.taskRow(taskId)).toEqual({ state: "waiting_user", revision: 3 });
  expect(await s.requestRow("a")).toMatchObject({ status: "pending" });
  expect(s.calls).toEqual(["choose q-1 undefined"]);
  await s.db.close();
});

test("a stale task revision rejects text and taps, and a lost task update rolls the claim back", async () => {
  const s = await setup();
  const taskId = await s.startTask();
  await s.ask(taskId);
  const { requestId, revision, digest } = s.cards[0]!;
  await s.db.database.run("UPDATE ha_tasks SET revision = revision + 1");
  expect(await s.questions.answerText(taskId, "SQLite", "voice")).toEqual({ rejected: "none" });
  expect(await s.questions.answer(requestId, "SQLite", revision, digest, "telegram")).toEqual({ rejected: "stale" });
  await s.db.database.run("UPDATE ha_tasks SET revision = ?", revision);
  await s.db.database.exec("CREATE TRIGGER skip_move BEFORE UPDATE ON ha_tasks BEGIN SELECT RAISE(IGNORE); END");
  await expect(s.questions.answerText(taskId, "SQLite", "voice")).rejects.toThrow("Question claim");
  expect(await s.requestRow(requestId)).toMatchObject({ status: "pending", ask_delivery: null });
  expect(s.calls).toEqual([]);
  await s.db.close();
});
