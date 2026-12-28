// Purpose: a pending ask_owner question survives the task's time cap (evo-p1-fix): it stays answerable while the cap is open or allowed, dies with a denied or expired cap, and holds over a restart.
import { expect, test } from "bun:test";
import { subscribeAttentionChanged } from "../channels/page/attention-events";
import { readAttention } from "../channels/page/page-attention";
import type { TaskHandle } from "../executor/types";
import { hostJobsOf } from "../ops/host-jobs";
import type { Notifier } from "../reach/notify";
import { actionDigest } from "./approvals";
import { Questions } from "./questions";
import { ASKED_EXPIRES, setup as crashed, until as settled } from "./recover-fixture";
import { TIME_CAP_MS } from "./run-task";
import { TEN_MINUTES, running, setup, until, type RequestRow } from "./run-task-fixture";

const OPTIONS = ["SQLite", "DuckDB"];

/**
 * A driven task that used its running hour and then parked on question q-1 before a tick saw the hour: both rows
 * are pending. A wait for the owner never uses the hour (k-taskcap-1), so the hour passes while the task runs.
 */
const askedThenCapped = async () => {
  const s = await setup();
  const { taskId, drive } = await running(s);
  s.handles.get(taskId)!.choose = (id, value) => {
    s.calls.push(`choose ${id} ${value}`);
    return true;
  };
  const questionText = "Which database?";
  s.stream.push({ type: "tool_use", id: "ask-1", tool: "ask_owner", input: { question: questionText, options: OPTIONS } });
  await until(async () => (await s.db.database.get("SELECT 1 FROM ha_task_events WHERE task = ? AND kind = 'tool_use'", taskId)) !== undefined);
  s.clock.now += TIME_CAP_MS;
  s.stream.push({ type: "question", requestId: "q-1", question: questionText, options: OPTIONS });
  await until(async () => (await s.capRow(taskId)) !== undefined);
  const [card] = await s.questions.pending();
  const cap = (await s.capRow(taskId)) as RequestRow;
  const tap = () => s.questions.answer("q-1", "SQLite", card!.revision, card!.digest, "page");
  const capAnswer = (decision: "allow" | "deny") =>
    s.controller.answer(cap.id, decision, cap.task_revision, cap.action_digest, { via: "page" });
  const question = () => s.db.database.get<{ status: string; ask_delivery: string | null }>(
    "SELECT status, ask_delivery FROM ha_requests WHERE id = 'q-1'",
  );
  const chosen = () => s.calls.filter((call) => call.startsWith("choose"));
  const stop = async () => {
    await s.controller.cancel(taskId, "the test is done");
    s.stream.push({ type: "result", ok: false, text: "interrupted", costUsd: 0 });
    await drive;
  };
  return { s, taskId, drive, cap, tap, capAnswer, question, chosen, stop };
};

test("a tap on the question while the cap is open is claimed once, and the task waits for the cap", async () => {
  const t = await askedThenCapped();
  expect(await t.tap()).toBe("answered");
  expect(await t.s.taskRow(t.taskId)).toMatchObject({ state: "waiting_user" });
  expect(await t.tap()).toEqual({ rejected: "stale" });
  expect(await t.capAnswer("allow")).toBe("approved");
  expect(await t.s.taskRow(t.taskId)).toMatchObject({ state: "running" });
  expect(t.chosen()).toEqual(["choose q-1 SQLite"]);
  await t.stop();
});

test.each(["completed", "failed", "expired"] as const)("a result racing a pending cap settles once: %s", async (ending) => {
  const t = await askedThenCapped();
  expect(await t.tap()).toBe("answered");
  t.s.stream.push({ type: "tool_result", toolUseId: "ask-1", text: "SQLite" });
  await until(async () => (await t.question())?.ask_delivery === "recorded");
  await t.s.advance(0);
  if (ending !== "completed") t.s.clock.now = t.cap.expires_at;
  const [job] = hostJobsOf({
    approvals: t.s.approvals, controller: { notify: t.s.controller.notify.bind(t.s.controller) }, requestGone: () => {},
  });
  const attention: Promise<Awaited<ReturnType<typeof readAttention>>>[] = [];
  const unsubscribe = subscribeAttentionChanged(() => {
    // Read independently of the fake clock so a due but still pending cap would be visible.
    attention.push(readAttention(t.s.db.database, t.cap.expires_at - 1));
  });
  try {
    if (ending === "expired") await job!.run(t.s.clock.now);
    t.s.stream.push({ type: "result", ok: ending === "completed", text: "executor finished", costUsd: 0 });
    await t.drive;
    await job!.run(t.cap.expires_at);
    expect(await t.s.taskRow(t.taskId)).toMatchObject({ state: ending === "expired" ? "needs_attention" : ending });
    expect(await t.s.requestRow(t.cap.id)).toMatchObject({ status: ending === "expired" ? "expired" : "invalidated" });
    expect(await t.capAnswer("deny")).toEqual({ rejected: ending === "expired" ? "expired" : "stale" });
    expect(t.s.calls.filter((call) => call === "steer interrupt ")).toHaveLength(ending === "expired" ? 1 : 0);
    expect(t.s.calls.filter((call) => call === "cancel")).toHaveLength(1);
    expect(await t.s.db.database.all("SELECT kind FROM ha_notifications WHERE task = ? ORDER BY rowid", t.taskId))
      .toEqual([{ kind: "question" }, { kind: "approval_needed" }, { kind: ending === "completed" ? "completed" : "failed" }]);
    expect(await Promise.all(attention)).toEqual([
      { requests: [], tasks: ending === "expired" ? [expect.objectContaining({ id: t.taskId })] : [] },
    ]);
  } finally {
    unsubscribe();
  }
});

test("the poller retires a cap left by an already completed task without reporting an expiry", async () => {
  const s = await crashed();
  const taskId = await s.insertTask({ state: "completed" });
  const requestId = await s.insertRequest(taskId, { kind: "time_cap" });
  expect(await s.deps.approvals.expireDue(s.clock.now)).toEqual([]);
  expect(await s.request(requestId)).toMatchObject({ status: "invalidated" });
  expect(await s.row(taskId)).toMatchObject({ state: "completed" });
});

test.each(["tap", "words"] as const)("an allowed cap leaves the task waiting on its question, then the %s resume it", async (how) => {
  const t = await askedThenCapped();
  expect(await t.capAnswer("allow")).toBe("approved");
  expect(await t.s.taskRow(t.taskId)).toMatchObject({ state: "waiting_user" });
  const answer = how === "tap" ? t.tap() : t.s.questions.answerText(t.taskId, "SQLite", "telegram");
  expect(await answer).toBe("answered");
  expect(await t.s.taskRow(t.taskId)).toMatchObject({ state: "running" });
  expect(t.chosen()).toEqual(["choose q-1 SQLite"]);
  await t.stop();
});

test.each(["denied", "expired by the driver", "expired by the poller"] as const)("a cap %s takes the question with it", async (ending) => {
  const t = await askedThenCapped();
  if (ending === "denied") expect(await t.capAnswer("deny")).toBe("denied");
  if (ending === "expired by the poller") {
    t.s.clock.now += TEN_MINUTES;
    await t.s.approvals.expireDue(t.s.clock.now);
  }
  await t.s.advance(ending === "expired by the driver" ? TEN_MINUTES : 0);
  await t.drive;
  expect(await t.question()).toEqual({ status: "invalidated", ask_delivery: "abandoned" });
  expect(await t.tap()).toEqual({ rejected: "stale" });
  expect(t.chosen()).toEqual(["choose q-1 undefined"]);
  expect(await t.s.taskRow(t.taskId)).toMatchObject({ state: "needs_attention" });
});

test("a steer since the question keeps a capped question stale: only the cap may have moved the task", async () => {
  const t = await askedThenCapped();
  t.s.clock.now += 1;
  const { revision } = await t.s.taskRow(t.taskId);
  expect(await t.s.controller.steer(t.taskId, "use the other one", "append", revision)).toBe("received");
  expect(await t.tap()).toEqual({ rejected: "stale" });
  expect(t.chosen()).toEqual([]);
  await t.stop();
});

test("a question that runs out while a cap is open leaves the task waiting for the cap", async () => {
  const t = await askedThenCapped();
  await t.s.db.database.run("UPDATE ha_requests SET expires_at = ? WHERE id = 'q-1'", t.s.clock.now);
  await t.s.approvals.expireDue(t.s.clock.now);
  expect(await t.s.taskRow(t.taskId)).toMatchObject({ state: "waiting_user" });
  expect(await t.capAnswer("allow")).toBe("approved");
  expect(await t.s.taskRow(t.taskId)).toMatchObject({ state: "running" });
  await t.stop();
});

/** A crash while ask_owner waited, with the hour's cap asked and answered before it. */
const cappedCrash = async (decision?: "allow") => {
  const s = await crashed();
  const { taskId, requestId, revision, digest } = await s.insertAskCrash();
  await s.deps.approvals.registerTimeCap(taskId);
  const cap = (await s.db.database.get<RequestRow>("SELECT * FROM ha_requests WHERE kind = 'time_cap'"))!;
  const capAnswer = (value: "allow" | "deny") =>
    s.deps.controller.answer(cap.id, value, cap.task_revision, cap.action_digest, { via: "page" });
  if (decision !== undefined) await capAnswer(decision);
  return { s, taskId, requestId, revision, digest, capAnswer };
};

test("an allowed cap does not stop a restart from holding the question, and the answer resumes", async () => {
  const { s, taskId, requestId, revision, digest } = await cappedCrash("allow");
  expect(await s.recover()).toMatchObject({ held: 1, needsAttention: 0 });
  expect(await s.deps.questions.answer(requestId, "Upload", revision, digest, "page")).toBe("answered");
  await settled(() => s.started.length === 1);
  expect(await s.row(taskId)).toMatchObject({ state: "running" });
});

test("a cap denied on a held question starts no executor", async () => {
  const s = await crashed();
  const { taskId, requestId } = await s.insertAskCrash();
  await s.recover();
  await s.deps.approvals.registerTimeCap(taskId);
  const cap = (await s.db.database.get<RequestRow>("SELECT * FROM ha_requests WHERE kind = 'time_cap'"))!;
  expect(await s.deps.controller.answer(cap.id, "deny", cap.task_revision, cap.action_digest, { via: "page" })).toBe("denied");
  expect(await s.request(requestId)).toMatchObject({ status: "invalidated" });
  expect((s.handles.get(taskId) as TaskHandle).held).toBe(true);
  expect(s.started).toHaveLength(0);
});

type Crashed = Awaited<ReturnType<typeof crashed>>;
type Shared = { db: Crashed["db"]; clock: Crashed["clock"]; handles: Crashed["handles"] };

/** A question bridge whose acknowledgement waits for `release`: the answer is committed and not yet sent. */
const pausedAck = (s: Shared) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const seen = { reached: false };
  const notifier = {
    acknowledgeQuestion: async () => {
      seen.reached = true;
      await gate;
    },
  } as Partial<Notifier> as Notifier;
  const questions = new Questions({
    database: s.db.database, now: () => s.clock.now, handles: s.handles, notifier,
    quiet: { start: "23:00", end: "08:00", timeZone: "America/Toronto" },
  });
  return { questions, seen, release: () => release() };
};

const delivery = (s: Pick<Shared, "db">) => s.db.database.get<{ status: string; ask_delivery: string | null }>(
  "SELECT status, ask_delivery FROM ha_requests WHERE kind = 'question'",
);

const caps = (s: Crashed) => s.db.database.all<RequestRow>("SELECT * FROM ha_requests WHERE kind = 'time_cap'");

/** A crash while ask_owner waited, the task's hour already over; `tick` runs one poll of the resumed driver. */
const overdueCrash = async () => {
  const s = await crashed();
  const sleepers: (() => void)[] = [];
  s.deps.sleep = () => new Promise<void>((resolve) => { sleepers.push(resolve); });
  const asked = await s.insertAskCrash();
  // The hour was used running before the crash (k-taskcap-1): the deadline is past and the active clock is full.
  await s.db.database.run(
    "UPDATE ha_tasks SET timeout_at = ?, active_ms = ? WHERE id = ?", s.clock.now - 1, TIME_CAP_MS, asked.taskId,
  );
  const tick = async () => {
    await settled(() => sleepers.length > 0);
    sleepers.shift()!();
    await settled(() => sleepers.length > 0);
  };
  return { s, ...asked, tick };
};

test.each(["marked hour", "legacy"] as const)("a restart before the driver polls an approved cap: %s", async (kind) => {
  const { s, taskId, requestId, revision, digest, tick } = await overdueCrash();
  await s.deps.approvals.registerTimeCap(taskId);
  const [cap] = await caps(s);
  const legacy = kind === "legacy";
  const capDigest = legacy
    ? actionDigest({ tool: "time_cap", input: null, taskId, taskRevision: cap!.task_revision })
    : cap!.action_digest;
  if (legacy) await s.db.database.run(
    "UPDATE ha_requests SET input_redacted = NULL, action_digest = ? WHERE id = ?", capDigest, cap!.id,
  );
  expect(await s.deps.controller.answer(cap!.id, "allow", cap!.task_revision, capDigest, { via: "page" })).toBe("approved");
  expect(await s.db.database.get("SELECT timeout_at FROM ha_tasks WHERE id = ?", taskId))
    .toEqual({ timeout_at: s.clock.now - 1 + (legacy ? 0 : TIME_CAP_MS) });
  expect(await s.recover()).toMatchObject({ held: 1, needsAttention: 0 });
  await tick();
  expect((await caps(s)).map((request) => request.status)).toEqual(legacy ? ["approved", "pending"] : ["approved"]);
  expect(await s.deps.questions.answer(requestId, "Upload", revision, digest, "page")).toBe("answered");
  await settled(() => s.started.length === 1);
  s.streams[0]!.push({ type: "result", ok: true, text: "done", costUsd: 0 });
  await settled(async () => (await s.row(taskId))?.state === "completed");
});

test.each(["cap first", "answer first"] as const)("a restart with the question and the cap both pending holds both: %s", async (order) => {
  const { s, taskId, requestId, revision, digest, tick } = await overdueCrash();
  await s.deps.approvals.registerTimeCap(taskId);
  const [cap] = await caps(s);
  expect(await s.recover()).toMatchObject({ held: 1, needsAttention: 0 });
  await tick();
  expect(await caps(s)).toEqual([cap!]);
  expect(await s.request(requestId)).toMatchObject({ status: "pending" });
  expect(await s.db.database.get("SELECT expires_at FROM ha_requests WHERE id = ?", requestId)).toEqual({ expires_at: ASKED_EXPIRES });
  const allow = async () => expect(await s.deps.controller.answer(cap!.id, "allow", cap!.task_revision, cap!.action_digest, { via: "page" })).toBe("approved");
  const answer = async () => expect(await s.deps.questions.answer(requestId, "Upload", revision, digest, "page")).toBe("answered");
  for (const step of order === "cap first" ? [allow, answer] : [answer, allow]) await step();
  await settled(() => s.started.length === 1);
  await tick();
  expect(await s.row(taskId)).toMatchObject({ state: "running" });
  expect(await caps(s)).toHaveLength(1);
});

test.each(["allow", undefined] as const)("a restart between a capped question's claim and its send records the answer once (cap: %s)", async (decision) => {
  const { s, taskId, requestId, revision, digest, capAnswer } = await cappedCrash(decision);
  const paused = pausedAck({ db: s.db, clock: s.clock, handles: s.handles });
  void paused.questions.answer(requestId, "Upload", revision, digest, "page");
  await settled(() => paused.seen.reached);
  expect(await delivery(s)).toEqual({ status: "answered", ask_delivery: "ready" });
  expect(await s.recover()).toMatchObject({ resumed: 1, needsAttention: 0 });
  expect(await delivery(s)).toEqual({ status: "answered", ask_delivery: "recorded" });
  expect(s.started).toHaveLength(1);
  expect(s.started[0]!.objective).toContain("Upload");
  expect(await s.events(taskId)).toContainEqual({ kind: "tool_result" });
  if (decision === undefined) {
    expect(await s.row(taskId)).toMatchObject({ state: "waiting_user" });
    expect(await capAnswer("allow")).toBe("approved");
    expect(await caps(s)).toHaveLength(1);
  }
});

test.each(["denied", "expired"] as const)("a cap %s while a held question's answer is unsent starts no executor", async (ending) => {
  const { s, taskId, requestId, revision, digest, tick } = await overdueCrash();
  expect(await s.recover()).toMatchObject({ held: 1 });
  await tick();
  const [cap] = await caps(s);
  const handle = s.handles.get(taskId)!;
  const choose = handle.choose!;
  let chosen = 0;
  handle.choose = (id, value) => {
    chosen += 1;
    return choose(id, value);
  };
  const paused = pausedAck({ db: s.db, clock: s.clock, handles: s.handles });
  const answered = paused.questions.answer(requestId, "Upload", revision, digest, "page");
  await settled(() => paused.seen.reached);
  if (ending === "denied") {
    expect(await s.deps.controller.answer(cap!.id, "deny", cap!.task_revision, cap!.action_digest, { via: "page" })).toBe("denied");
  } else {
    s.clock.now += TEN_MINUTES;
    await s.deps.approvals.expireDue(s.clock.now);
  }
  paused.release();
  await answered;
  expect(chosen).toBe(0);
  expect(s.started).toHaveLength(0);
  expect(await delivery(s)).toEqual({ status: "answered", ask_delivery: "abandoned" });
});

test.each(["denied", "expired"] as const)("a cap %s while a live question's answer is unsent sends nothing", async (ending) => {
  const t = await askedThenCapped();
  const paused = pausedAck({ db: t.s.db, clock: t.s.clock, handles: t.s.handles });
  const card = (await t.s.questions.pending())[0]!;
  const answered = paused.questions.answer("q-1", "SQLite", card.revision, card.digest, "page");
  await until(() => Promise.resolve(paused.seen.reached));
  if (ending === "denied") expect(await t.capAnswer("deny")).toBe("denied");
  else {
    t.s.clock.now += TEN_MINUTES;
    await t.s.approvals.expireDue(t.s.clock.now);
  }
  paused.release();
  await answered;
  expect(t.chosen()).toEqual([]);
  expect(await t.question()).toEqual({ status: "answered", ask_delivery: "abandoned" });
  await t.s.advance(0);
  await t.drive;
});
