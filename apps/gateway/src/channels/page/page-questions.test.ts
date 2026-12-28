// The page's question routes (evo-a2): `POST /api/questions/answer` and `GET /api/questions/:id` against a real
// database, a real question bridge and a real task controller; only the executor handle is a stand-in.
// Checked: the strict body, every status of dev guide 4.2, that an approval id is never a question, and that no
// response carries an option or an answer text. Caller: `bun test`.

import { expect, test } from "bun:test";
import { Approvals } from "../../agent/approvals";
import { Questions, questionDigest } from "../../agent/questions";
import { SqliteTaskController } from "../../agent/tasks";
import { openDb } from "../../db/open";
import type { TaskHandle } from "../../executor/types";
import { startGateway, tokenInPage, type GatewayState } from "./gateway";
import { handleQuestionsRequest } from "./page-questions";

const QUIET = { start: "23:00", end: "08:00", timeZone: "America/Toronto" };
const START = Date.parse("2026-11-05T19:00:00Z");
const OPTIONS = ["SQLite", "DuckDB"];
const BASE = "http://127.0.0.1:3000";

const rig = async () => {
  const db = await openDb(":memory:");
  const clock = { now: START };
  const handles = new Map<string, TaskHandle>();
  const chosen: string[] = [];
  const handle: TaskHandle = {
    events: (async function* () {})(),
    steer: async () => {},
    cancel: async () => {},
    answer: () => {},
    choose: (_requestId, value) => {
      chosen.push(String(value));
      return true;
    },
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
  const door = { database: db.database, questions, now: () => clock.now };

  const ask = async (requestId = "q-1") => {
    const event = { type: "question" as const, requestId, question: "Which database?", options: OPTIONS };
    await controller.record(started.taskId, event);
    await questions.register(started.taskId, event, { handle });
    const row = await db.database.get<{ task_revision: number; action_digest: string }>(
      "SELECT task_revision, action_digest FROM ha_requests WHERE id = ?", requestId,
    );
    return { id: requestId, revision: row!.task_revision, digest: row!.action_digest };
  };
  const submit = (body: unknown, init: RequestInit = {}) =>
    handleQuestionsRequest(
      new Request(`${BASE}/api/questions/answer`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: typeof body === "string" ? body : JSON.stringify(body),
        ...init,
      }),
      new URL(`${BASE}/api/questions/answer`),
      door,
    );
  const status = (id: string, method = "GET") =>
    handleQuestionsRequest(
      new Request(`${BASE}/api/questions/${id}`, { method }),
      new URL(`${BASE}/api/questions/${id}`),
      door,
    );
  const row = (id: string) =>
    db.database.get<{ status: string; answered_via: string | null; heard_text: string | null }>(
      "SELECT status, answered_via, heard_text FROM ha_requests WHERE id = ?", id,
    );
  return { db, clock, handles, chosen, controller, questions, approvals, ask, submit, status, row, taskId: started.taskId };
};

const pick = (key: { id: string; revision: number; digest: string }, optionIndex: number) => ({
  ...key, schema: "choice.v1", optionIndex,
});

test("a valid option is claimed through the shared bridge as the page and the executor receives it", async () => {
  const r = await rig();
  const key = await r.ask();
  const response = await r.submit(pick(key, 1));

  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual({ id: "q-1", status: "answered", delivery: "sending" });
  expect(await r.row("q-1")).toEqual({ status: "answered", answered_via: "page", heard_text: "DuckDB" });
  expect(r.chosen).toEqual(["DuckDB"]);
});

test("an approval id is no question: answer and status both say unknown_question", async () => {
  const r = await rig();
  await r.db.database.run(
    `INSERT INTO ha_requests (id, task, kind, task_revision, tool, input_redacted, action_digest, spoken_prompt,
       status, expires_at, created_at) VALUES ('ap-1', ?, 'approval', 3, 'bash', '{}', ?, 'Allow?', 'pending', ?, ?)`,
    r.taskId, "0".repeat(64), START + 1_000_000, START,
  );
  const answer = await r.submit(pick({ id: "ap-1", revision: 3, digest: "0".repeat(64) }, 0));
  expect(answer.status).toBe(404);
  expect(await answer.json()).toMatchObject({ code: "unknown_question" });
  expect((await r.status("ap-1")).status).toBe(404);
  expect((await r.status("missing")).status).toBe(404);
  expect((await r.row("ap-1"))!.status).toBe("pending");
});

test("an option outside the stored options is invalid_value and claims nothing", async () => {
  const r = await rig();
  const key = await r.ask();
  for (const index of [2, -1]) {
    const response = await r.submit(pick(key, index));
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ code: "invalid_value" });
  }
  expect((await r.row("q-1"))!.status).toBe("pending");
  expect(r.chosen).toEqual([]);
});

test("a body outside the five keys of choice.v1 is invalid_body", async () => {
  const r = await rig();
  const key = await r.ask();
  const bad: unknown[] = [
    { ...pick(key, 0), decision: "allow" },
    { ...pick(key, 0), task: "t-1" },
    { ...pick(key, 0), via: "telegram" },
    { ...pick(key, 0), text: "free words" },
    pick(key, 0.5),
    { ...pick(key, 0), schema: "form.v1" },
    { ...pick(key, 0), revision: "3" },
    { id: key.id, revision: key.revision, digest: key.digest, schema: "choice.v1" },
    "not json",
    "[1]",
  ];
  for (const body of bad) {
    const response = await r.submit(body);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "invalid_body" });
  }
  expect((await r.row("q-1"))!.status).toBe("pending");
});

test("a stale revision or a different digest is 409 and claims nothing", async () => {
  const r = await rig();
  const key = await r.ask();
  const revision = await r.submit(pick({ ...key, revision: key.revision + 1 }, 0));
  expect(revision.status).toBe(409);
  expect(await revision.json()).toMatchObject({ code: "stale_revision" });
  const digest = await r.submit(pick({ ...key, digest: questionDigest("Other?", OPTIONS, key.revision) }, 0));
  expect(digest.status).toBe(409);
  expect(await digest.json()).toMatchObject({ code: "digest_mismatch" });
  expect((await r.row("q-1"))!.status).toBe("pending");
});

test("an answered question is 409 already_answered with the channel and never the answer text", async () => {
  const r = await rig();
  const key = await r.ask();
  expect((await r.submit(pick(key, 1))).status).toBe(200);

  const again = await r.submit(pick(key, 0));
  expect(again.status).toBe(409);
  const body = await again.json();
  expect(body).toMatchObject({ code: "already_answered", answeredVia: "page" });
  expect(JSON.stringify(body)).not.toContain("DuckDB");
  expect(r.chosen).toEqual(["DuckDB"]);

  const telegram = await rig();
  const other = await telegram.ask();
  expect(await telegram.questions.answer("q-1", "SQLite", other.revision, other.digest, "telegram")).toBe("answered");
  expect(await (await telegram.submit(pick(other, 1))).json()).toMatchObject({ code: "already_answered", answeredVia: "telegram" });

  const words = await rig();
  const third = await words.ask();
  await words.questions.answerText(words.taskId, "SQLite", "thread:id:7");
  expect(await (await words.submit(pick(third, 1))).json()).toMatchObject({ code: "already_answered", answeredVia: "chat" });
});

test("a cancelled task's question is 409 invalidated and an expired one is 410", async () => {
  const cancelled = await rig();
  const key = await cancelled.ask();
  await cancelled.controller.cancel(cancelled.taskId, "stopped");
  const invalidated = await cancelled.submit(pick(key, 0));
  expect(invalidated.status).toBe(409);
  expect(await invalidated.json()).toMatchObject({ code: "invalidated" });

  const late = await rig();
  const lateKey = await late.ask();
  late.clock.now += 3 * 60 * 60 * 1000;
  const expired = await late.submit(pick(lateKey, 0));
  expect(expired.status).toBe(410);
  expect(await expired.json()).toMatchObject({ code: "expired" });
  expect(late.chosen).toEqual([]);
});

test("without a live executor handle the answer is 503 and the question stays open", async () => {
  const r = await rig();
  const key = await r.ask();
  r.handles.delete(r.taskId);
  const response = await r.submit(pick(key, 0));
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ code: "executor_unavailable" });
  expect((await r.row("q-1"))!.status).toBe("pending");
});

test("the body must be JSON and at most 16 KiB, counted on the stream and not on the header", async () => {
  const r = await rig();
  const key = await r.ask();
  const media = await r.submit(pick(key, 0), { headers: { "content-type": "text/plain" } });
  expect(media.status).toBe(415);
  const missing = await r.submit(pick(key, 0), { headers: {} });
  expect(missing.status).toBe(415);

  const big = JSON.stringify({ ...pick(key, 0), digest: "a".repeat(17 * 1024) });
  const declared = await r.submit(big);
  expect(declared.status).toBe(413);

  const chunk = new TextEncoder().encode("x".repeat(8 * 1024));
  const streamed = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let index = 0; index < 3; index += 1) controller.enqueue(chunk);
      controller.close();
    },
  });
  const unbounded = await handleQuestionsRequest(
    new Request(`${BASE}/api/questions/answer`, {
      method: "POST", headers: { "content-type": "application/json" }, body: streamed, duplex: "half",
    } as RequestInit),
    new URL(`${BASE}/api/questions/answer`),
    { database: r.db.database, questions: r.questions, now: () => r.clock.now },
  );
  expect(unbounded.status).toBe(413);
  expect((await r.row("q-1"))!.status).toBe("pending");
});

test("only POST answers and only GET reads", async () => {
  const r = await rig();
  await r.ask();
  const get = await handleQuestionsRequest(
    new Request(`${BASE}/api/questions/answer`), new URL(`${BASE}/api/questions/answer`),
    { database: r.db.database, questions: r.questions, now: () => r.clock.now },
  );
  expect(get.status).toBe(405);
  expect(get.headers.get("allow")).toBe("POST");
  expect((await r.status("q-1", "POST")).status).toBe(405);
  expect((await r.status("q-1", "DELETE")).status).toBe(405);
});

test("the status is a minimal projection: pending, answered with its channel, cancelled, expired, closed by policy", async () => {
  const r = await rig();
  const key = await r.ask();
  const pending = await r.status("q-1");
  expect(pending.headers.get("cache-control")).toBe("no-store");
  expect(await pending.json()).toEqual({
    id: "q-1", revision: key.revision, deadlineAt: START + 2 * 60 * 60 * 1000, status: "pending",
  });

  await r.submit(pick(key, 1));
  const answered = (await (await r.status("q-1")).json()) as Record<string, unknown>;
  expect(answered).toEqual({
    id: "q-1", revision: key.revision, deadlineAt: START + 2 * 60 * 60 * 1000,
    status: "answered", delivery: "sending", answeredVia: "page", answeredAt: START,
  });
  expect(JSON.stringify(answered)).not.toContain("DuckDB");

  const cancelled = await rig();
  await cancelled.ask();
  await cancelled.controller.cancel(cancelled.taskId, "stopped");
  expect(await (await cancelled.status("q-1")).json()).toMatchObject({ status: "cancelled" });

  const late = await rig();
  await late.ask();
  late.clock.now += 3 * 60 * 60 * 1000;
  expect(await (await late.status("q-1")).json()).toMatchObject({ status: "expired" });
  await late.approvals.expireDue(late.clock.now);
  expect(await (await late.status("q-1")).json()).toMatchObject({ status: "expired" });

  const policy = await rig();
  await policy.ask();
  await policy.db.database.run(
    "UPDATE ha_requests SET status = 'answered', answered_via = 'policy', answered_at = ? WHERE id = 'q-1'", START,
  );
  const closed = (await (await policy.status("q-1")).json()) as Record<string, unknown>;
  expect(closed.status).toBe("closed");
  expect("answeredVia" in closed).toBe(false);
});

const EMPTY_STATE: GatewayState = {
  voice: "IDLE", tasks: [], requests: [], notifications: [],
  oralApproval: null, history: { day: "2026-11-05", timeZone: "UTC", approvals: [], tasks: [] }, notes: null,
};

test("the gateway serves the routes only behind the page token and a loopback Origin", async () => {
  const r = await rig();
  const key = await r.ask();
  const gateway = startGateway({
    port: 0, questions: { database: r.db.database, questions: r.questions, now: () => r.clock.now },
    createTurn: () => { throw new Error("HTTP must not create a Turn"); },
    state: async () => EMPTY_STATE, onClientState() {}, onNotificationAck() {},
  });
  try {
    const base = `http://127.0.0.1:${gateway.port}`;
    const token = tokenInPage(await (await fetch(`${base}/`)).text())!;
    const body = JSON.stringify(pick(key, 0));
    const post = (query: string, headers: Record<string, string> = {}) =>
      fetch(`${base}/api/questions/answer${query}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });

    expect((await post("")).status).toBe(403);
    expect((await post(`?token=${token}`, { origin: "http://evil.example" })).status).toBe(403);
    expect((await fetch(`${base}/api/questions/q-1`)).status).toBe(403);
    expect((await r.row("q-1"))!.status).toBe("pending");

    const answered = await post(`?token=${token}`, { origin: base });
    expect(answered.status).toBe(200);
    expect(await answered.json()).toMatchObject({ id: "q-1", status: "answered" });
    const read = await fetch(`${base}/api/questions/q-1?token=${token}`);
    expect(await read.json()).toMatchObject({ status: "answered", answeredVia: "page" });
  } finally {
    await gateway.stop();
  }
});
