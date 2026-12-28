// The attention signal (evo-a2): the hub's subscribe, unsubscribe and failure isolation, and that the commits of a
// question — register, claim, delivery, cancel, expiry — each emit after they commit. Real database, bridge and
// controller. Caller: `bun test`.

import { expect, test } from "bun:test";
import { Approvals } from "../../agent/approvals";
import { Questions } from "../../agent/questions";
import { SqliteTaskController } from "../../agent/tasks";
import { openDb } from "../../db/open";
import type { TaskHandle } from "../../executor/types";
import { emitAttentionChanged, subscribeAttentionChanged } from "./attention-events";

const QUIET = { start: "23:00", end: "08:00", timeZone: "America/Toronto" };
const START = Date.parse("2026-11-05T19:00:00Z");

test("every subscriber hears an emission until it unsubscribes, and a throwing one hides nothing from the others", () => {
  const heard: string[] = [];
  const stopA = subscribeAttentionChanged(() => heard.push("a"));
  const stopThrowing = subscribeAttentionChanged(() => {
    throw new Error("a listener fails");
  });
  const stopB = subscribeAttentionChanged(() => heard.push("b"));

  emitAttentionChanged();
  expect(heard).toEqual(["a", "b"]);
  stopA();
  emitAttentionChanged();
  expect(heard).toEqual(["a", "b", "b"]);
  stopThrowing();
  stopB();
  emitAttentionChanged();
  expect(heard).toHaveLength(3);
});

const rig = async () => {
  const db = await openDb(":memory:");
  const clock = { now: START };
  const handles = new Map<string, TaskHandle>();
  const handle: TaskHandle = {
    events: (async function* () {})(),
    steer: async () => {},
    cancel: async () => {},
    answer: () => {},
    choose: () => true,
    sessionId: undefined,
  };
  const controller = new SqliteTaskController({
    database: db.database, root: "/tmp", now: () => clock.now, launch: async () => {}, handles,
  });
  const questions = new Questions({ database: db.database, now: () => clock.now, quiet: QUIET, handles });
  const approvals = new Approvals({
    database: db.database, now: () => clock.now, quiet: QUIET, approvalMinutes: 120,
    onQuestionExpired: (requestId, taskId) => handles.get(taskId)?.choose?.(requestId, undefined),
  });
  const started = await controller.start({
    requestKey: `session-1:${crypto.randomUUID()}`, objective: "fix the failing check", constraints: [], acceptance: [],
  });
  if ("refused" in started) throw new Error(started.refused);
  await controller.record(started.taskId, { type: "init", sessionId: "session-1" });
  handles.set(started.taskId, handle);
  const ask = async () => {
    const event = { type: "question" as const, requestId: "q-1", question: "Which database?", options: ["SQLite", "DuckDB"] };
    await controller.record(started.taskId, event);
    await questions.register(started.taskId, event, { handle });
  };
  return { db, clock, controller, questions, approvals, ask, taskId: started.taskId };
};

/** How many emissions `action` makes. */
const emissions = async (action: () => Promise<unknown>): Promise<number> => {
  let count = 0;
  const stop = subscribeAttentionChanged(() => void (count += 1));
  try {
    await action();
  } finally {
    stop();
  }
  return count;
};

test("a registered question emits, and so does its claim and the delivery that follows", async () => {
  const r = await rig();
  expect(await emissions(r.ask)).toBeGreaterThanOrEqual(1);

  const row = await r.db.database.get<{ task_revision: number; action_digest: string }>(
    "SELECT task_revision, action_digest FROM ha_requests WHERE id = 'q-1'",
  );
  const claim = await emissions(() => r.questions.answer("q-1", "DuckDB", row!.task_revision, row!.action_digest, "page"));
  expect(claim).toBe(2);
});

test("a refused claim emits nothing", async () => {
  const r = await rig();
  await r.ask();
  expect(await emissions(() => r.questions.answer("q-1", "DuckDB", 99, "0".repeat(64), "page"))).toBe(0);
});

test("a cancel that retires the question emits", async () => {
  const r = await rig();
  await r.ask();
  expect(await emissions(() => r.controller.cancel(r.taskId, "stopped"))).toBe(1);
});

test("an expiry that retires the question emits, and a sweep with nothing due does not", async () => {
  const r = await rig();
  await r.ask();
  expect(await emissions(() => r.approvals.expireDue(START))).toBe(0);
  r.clock.now += 3 * 60 * 60 * 1000;
  expect(await emissions(() => r.approvals.expireDue(r.clock.now))).toBe(1);
});
