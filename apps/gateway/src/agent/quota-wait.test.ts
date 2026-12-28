// s-quota-1: a task that hits a usage limit waits for the limit to reset and resumes by itself.
// A fake clock and a fake executor; no provider, no model and no child process.
import { expect, test } from "bun:test";
import { createQuotaJob, hostJobsOf } from "../ops/host-jobs";
import { TIME_CAP_MS } from "./run-task";
import { running, setup, until } from "./run-task-fixture";

/** The provider's own words (the cindy shape): the limit resets at 1:20am in the system's zone. */
const LIMIT = "Claude usage limit reached. Your usage limit resets 1:20am.";
/** The instant that text names: 1:20 local, the zone a text without a zone of its own is read in. */
const RESET_AT = new Date(2026, 10, 6, 1, 20).getTime();
/** The task resumes a minute after the limit resets. */
const RESUME_AT = RESET_AT + 60_000;
/** The subscription model: the owner's plan, not a billed key. */
const SUBSCRIPTION = "magpie/group/deepseek-flash";

type Row = {
  state: string;
  session_id: string | null;
  quota_waits: number;
  resume_at: number | null;
  timeout_at: number | null;
};

/** The task's row as the wait left it. */
const rowOf = (s: Awaited<ReturnType<typeof setup>>, taskId: string) =>
  s.db.database.get<Row>("SELECT state, session_id, quota_waits, resume_at, timeout_at FROM ha_tasks WHERE id = ?", taskId);

/** The notices the owner heard about the task. */
const notices = (s: Awaited<ReturnType<typeof setup>>, taskId: string) =>
  s.db.database.all<{ kind: string; payload: string }>(
    "SELECT kind, payload FROM ha_notifications WHERE task = ?",
    taskId,
  );

/** A task that hit a usage limit and is parked until the limit resets. */
const parked = async (model = SUBSCRIPTION) => {
  const s = await setup();
  s.deps.executorModel = () => model;
  const { taskId, drive } = await running(s);
  s.stream.push({ type: "result", ok: false, text: LIMIT, costUsd: 0 });
  await drive;
  return { s, taskId };
};

test("the host's job list carries the quota job", () => {
  const jobs = hostJobsOf({ quota: { run: async () => {} }, controller: {}, requestGone: () => {} });
  expect(jobs.map((job) => job.name)).toEqual(["quota"]);
});

test("a usage limit parks the task until the limit resets", async () => {
  const { s, taskId } = await parked();

  expect(await rowOf(s, taskId)).toMatchObject({
    state: "needs_attention",
    // The session id stays: the resume needs it.
    session_id: "session-1",
    quota_waits: 1,
    resume_at: RESUME_AT,
  });
  // The child is cancelled and its handle dropped, so nothing of it is left running.
  expect(s.handles.has(taskId)).toBe(false);
  expect(s.calls).toContain("cancel");
  // One notice, with the time the code computed.
  const said = await notices(s, taskId);
  expect(said.map((notice) => notice.kind)).toEqual(["failed"]);
  expect(JSON.parse(said[0]!.payload).text).toBe("waiting for the usage limit until 01:20");
});

test("the host job resumes the parked task with its stored session id", async () => {
  const { s, taskId } = await parked();

  await createQuotaJob(s.deps).run(RESUME_AT);
  await until(() => s.started.length === 2);

  // The session is resumed, not briefed again, and the recap is its first prompt.
  expect(s.started[1]).toMatchObject({ resumeSessionId: "session-1" });
  expect(s.started[1]?.objective).toContain("Resumed after a restart.");
  // The task runs again, with a fresh hour.
  expect(await rowOf(s, taskId)).toMatchObject({
    state: "recovering",
    resume_at: null,
    timeout_at: RESUME_AT + TIME_CAP_MS,
  });
});

test("a resume after a five hour wait asks for no time cap", async () => {
  const { s, taskId } = await parked();

  // The limit is long over: the stored hour is long past, and the fresh one covers the session.
  s.clock.now = RESUME_AT + 5 * 60 * 60 * 1000;
  const resumedAt = s.clock.now;
  await createQuotaJob(s.deps).run(s.clock.now);
  await until(() => s.started.length === 2);
  await s.advance(3000);

  expect(await rowOf(s, taskId)).toMatchObject({ timeout_at: resumedAt + TIME_CAP_MS });
  const caps = await s.db.database.all(
    "SELECT * FROM ha_requests WHERE task = ? AND kind = 'time_cap'",
    taskId,
  );
  expect(caps).toHaveLength(0);
});

test("a task whose limit has reset resumes while another task runs", async () => {
  const { s, taskId } = await parked();

  // Another task is running: the parked one resumes beside it.
  await s.db.database.run(
    `INSERT INTO ha_tasks (id, project, request_key, objective, constraints, acceptance, state, created_at)
     VALUES ('active-1', 'demo', 'key-active', 'another task', '[]', '[]', 'running', ?)`,
    s.clock.now,
  );

  await createQuotaJob(s.deps).run(RESUME_AT);
  await until(() => s.started.length === 2);

  expect(await rowOf(s, taskId)).toMatchObject({ state: "recovering", resume_at: null });
});

test("a task on a model outside the subscription route waits for the limit too", async () => {
  const { s, taskId } = await parked("openai/gpt-x");

  expect(await rowOf(s, taskId)).toMatchObject({
    state: "needs_attention",
    session_id: "session-1",
    quota_waits: 1,
    resume_at: RESUME_AT,
  });
});

test("a fourth limit waits like the first", async () => {
  const s = await setup();
  s.deps.executorModel = () => SUBSCRIPTION;
  const { taskId, drive } = await running(s);
  await s.db.database.run("UPDATE ha_tasks SET quota_waits = 3 WHERE id = ?", taskId);

  s.stream.push({ type: "result", ok: false, text: LIMIT, costUsd: 0 });
  await drive;

  expect(await rowOf(s, taskId)).toMatchObject({
    state: "needs_attention",
    quota_waits: 4,
    resume_at: RESUME_AT,
  });
});
