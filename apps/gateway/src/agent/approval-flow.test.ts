// The approval bridge and the controller's steer, cancel and answer, against an in-memory database
// and a fake handle. Caller: `bun test`. No executor, no Pi Durable, no network.

import { expect, test } from "bun:test";
import type { TaskHandle } from "../executor/types";
import { openDb } from "../db/open";
import type { QuietHours } from "../reach/quiet";
import { actionDigest, Approvals, redactInput } from "./approvals";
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
  // What the controller and the bridge asked of the executor, in order.
  const calls: string[] = [];
  const handle: TaskHandle = {
    events: (async function* () {})(),
    steer: async (text, mode) => {
      calls.push(`steer ${mode} ${text}`);
    },
    cancel: async () => {
      calls.push("cancel");
    },
    answer: (requestId, decision) => {
      calls.push(`answer ${requestId} ${decision}`);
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
  const approvals = new Approvals({ database: db.database, now: () => clock.now, quiet: QUIET, approvalMinutes: 120 });

  /** A task the executor has started: `running`, revision 2, its handle registered. */
  const startTask = async (requestKey = "session-1:call-1") => {
    const result = await controller.start({
      requestKey,
      objective: "fix the failing check",
      constraints: [],
      acceptance: [],
    });
    if ("refused" in result) throw new Error(result.refused);
    await controller.record(result.taskId, { type: "init", sessionId: "session-1" });
    handles.set(result.taskId, handle);
    return result.taskId;
  };

  /** One approval as the executor reports it, recorded and then registered: returns what to say. */
  const request = async (
    taskId: string,
    requestId = "req-1",
    input: unknown = { command: "bun test" },
  ) => {
    const event = { type: "approval_request" as const, requestId, tool: "Bash", input };
    await controller.record(taskId, event);
    return approvals.register(taskId, event, { handle });
  };

  const taskRow = (taskId: string) =>
    db.database.get<{ state: string; revision: number }>("SELECT state, revision FROM ha_tasks WHERE id = ?", taskId);
  const requestRow = (requestId: string) =>
    db.database.get<{
      id: string;
      task: string;
      kind: string;
      task_revision: number;
      tool: string | null;
      input_redacted: string | null;
      action_digest: string;
      spoken_prompt: string;
      status: string;
      expires_at: number;
      answered_at: number | null;
    }>("SELECT * FROM ha_requests WHERE id = ?", requestId);
  const events = (taskId: string) =>
    db.database.all<{ seq: number; kind: string; payload: string; late: number }>(
      "SELECT seq, kind, payload, late FROM ha_task_events WHERE task = ? ORDER BY seq",
      taskId,
    );
  /** The digest the owner was shown: what `answer` must pass back (i42). */
  const digestOf = async (requestId = "req-1") => {
    const row = await requestRow(requestId);
    if (row === undefined) throw new Error(`request ${requestId} not found`);
    return row.action_digest;
  };

  return { db, clock, controller, approvals, handles, calls, handle, startTask, request, taskRow, requestRow, digestOf, events };
};

type Setup = Awaited<ReturnType<typeof setup>>;

test("register parks the task, keeps a digest and a redacted input, and expires in two hours", async () => {
  const s = await setup();
  const taskId = await s.startTask();
  const input = {
    command: "deploy --token abc123",
    api_key: "sk-live-1",
    nested: { password: "hunter2", note: "x".repeat(400) },
  };

  const prompt = await s.request(taskId, "req-1", input);

  const row = await s.requestRow("req-1");
  expect(row).toMatchObject({
    task: taskId,
    kind: "approval",
    task_revision: 3,
    tool: "Bash",
    status: "pending",
    expires_at: s.clock.now + TWO_HOURS,
    answered_at: null,
  });
  // The digest covers the tool, the input, the task and the revision the owner answers.
  expect(row?.action_digest).toBe(actionDigest({ tool: "Bash", input, taskId, taskRevision: 3 }));
  // Values under a secret-looking key are gone; an approval keeps the whole input (d-approval-1).
  const stored = JSON.parse(row?.input_redacted ?? "");
  expect(stored).toEqual({
    command: "deploy --token abc123",
    api_key: "[redacted]",
    nested: { password: "[redacted]", note: "x".repeat(400) },
  });
  expect(prompt).toContain(`Task ${taskId} needs your approval for Bash`);
  expect(prompt).toContain("Allow or deny?");
  expect(prompt).not.toContain("sk-live-1");
  expect(prompt).not.toContain("hunter2");

  expect(await s.taskRow(taskId)).toEqual({ state: "waiting_user", revision: 3 });
  expect(s.calls).toEqual([]);
});

test("the digest is stable across key order and bound to the revision, the task and the tool", () => {
  const action = { tool: "Bash", input: { command: "bun test", cwd: "/tmp/w" }, taskId: "t-1", taskRevision: 3 };
  expect(actionDigest({ ...action, input: { cwd: "/tmp/w", command: "bun test" } })).toBe(actionDigest(action));
  expect(actionDigest({ ...action, taskRevision: 4 })).not.toBe(actionDigest(action));
  expect(actionDigest({ ...action, taskId: "t-2" })).not.toBe(actionDigest(action));
  expect(actionDigest({ ...action, tool: "Write" })).not.toBe(actionDigest(action));
  expect(actionDigest(action)).toMatch(/^[0-9a-f]{64}$/);
  // Nested objects are ordered too.
  expect(redactInput({ b: 1, a: { d: 2, c: 3 } })).toBe('{"b":1,"a":{"d":2,"c":3}}');
});

test("an approval asked at 23:10 expires at 10:00, not at 01:10", async () => {
  const s = await setup();
  const taskId = await s.startTask();
  // 2026-11-06T04:10:00Z: 23:10 EST.
  s.clock.now = Date.parse("2026-11-06T04:10:00Z");
  await s.request(taskId);

  expect((await s.requestRow("req-1"))?.expires_at).toBe(Date.parse("2026-11-06T15:00:00Z"));
});

test.each([
  { at: START, expiresAt: START + 30 * 60 * 1000 },
  { at: Date.parse("2026-11-06T04:10:00Z"), expiresAt: Date.parse("2026-11-06T13:30:00Z") },
])("the configured TTL applies after quiet hours: %j (i35)", async ({ at, expiresAt }) => {
  const s = await setup();
  s.clock.now = at;
  // What `run.ts` hands `createRealTasks`: the minutes of `config.caps.approvalMinutes`.
  const approvals = new Approvals({
    database: s.db.database,
    now: () => s.clock.now,
    quiet: QUIET,
    approvalMinutes: 30,
  });
  const taskId = await s.startTask();
  const event = { type: "approval_request" as const, requestId: "req-1", tool: "Bash", input: { command: "bun test" } };
  await s.controller.record(taskId, event);
  await approvals.register(taskId, event, { handle: s.handle });

  expect((await s.requestRow("req-1"))?.expires_at).toBe(expiresAt);
  s.clock.now = expiresAt - 1;
  expect(await approvals.expireDue(s.clock.now)).toEqual([]);
  s.clock.now += 1;
  expect(await approvals.expireDue(s.clock.now)).toEqual([{ requestId: "req-1", taskId }]);
  expect(await s.taskRow(taskId)).toMatchObject({ state: "needs_attention" });
  expect(s.calls).toEqual(["answer req-1 deny"]);
});

test("S5: a yes after expiry is rejected and the parked call is denied, not allowed", async () => {
  const s = await setup();
  const taskId = await s.startTask();
  await s.request(taskId);
  const digest = await s.digestOf();

  // Past the deadline: the request expires, the task needs attention, the parked call is denied.
  s.clock.now += TWO_HOURS + 1;
  expect(await s.approvals.expireDue(s.clock.now)).toEqual([{ requestId: "req-1", taskId }]);
  expect(await s.requestRow("req-1")).toMatchObject({
    status: "expired",
    answered_at: s.clock.now,
  });
  expect(await s.taskRow(taskId)).toEqual({ state: "needs_attention", revision: 4 });
  expect(s.calls).toEqual(["answer req-1 deny"]);

  // The owner's late "yes" approves nothing and reaches no handle.
  expect(await s.controller.answer("req-1", "allow", 3, digest, { via: "page" })).toEqual({ rejected: "expired" });
  expect(s.calls).toEqual(["answer req-1 deny"]);
  // Nothing more is due the second time.
  expect(await s.approvals.expireDue(s.clock.now)).toEqual([]);
});

test("expiry denies only the tasks this process was holding", async () => {
  const s = await setup();
  const taskId = await s.startTask();
  await s.request(taskId);

  // A bridge built after a restart holds no handle: the row expires, no promise is touched.
  const afterRestart = new Approvals({ database: s.db.database, now: () => s.clock.now, quiet: QUIET, approvalMinutes: 120 });
  s.clock.now += TWO_HOURS + 1;
  expect(await afterRestart.expireDue(s.clock.now)).toEqual([{ requestId: "req-1", taskId }]);
  expect(s.calls).toEqual([]);
  expect(await s.requestRow("req-1")).toMatchObject({ status: "expired" });
});

test("S5: a yes after a cancel is rejected; the cancel path ends in cancelled", async () => {
  const s = await setup();
  const taskId = await s.startTask();
  await s.request(taskId);
  const digest = await s.digestOf();

  expect(await s.controller.cancel(taskId, "wrong project")).toBe("cancel_requested");
  expect(await s.taskRow(taskId)).toEqual({ state: "cancel_requested", revision: 4 });
  expect((await s.requestRow("req-1"))?.status).toBe("invalidated");
  expect(s.calls).toEqual(["cancel"]);

  expect(await s.controller.answer("req-1", "allow", 3, digest, { via: "page" })).toEqual({ rejected: "stale" });
  expect(s.calls).toEqual(["cancel"]);

  // S4: events after the cancel are late, and the executor's own failure confirms the cancel.
  await s.controller.record(taskId, { type: "progress", text: "one more file" });
  expect(await s.taskRow(taskId)).toEqual({ state: "cancel_requested", revision: 4 });
  await s.controller.record(taskId, { type: "result", ok: false, text: "interrupted", costUsd: 0 });
  expect(await s.taskRow(taskId)).toEqual({ state: "cancelled", revision: 5 });
  expect((await s.events(taskId)).map((event) => [event.kind, event.late])).toEqual([
    ["created", 0],
    ["init", 0],
    ["approval_request", 0],
    ["progress", 1],
    ["result", 1],
  ]);

  // A second cancel is refused, and a steer on the cancelled task conflicts.
  expect(await s.controller.cancel(taskId, "again")).toEqual({ refused: `task ${taskId} is cancelled` });
  expect(await s.controller.steer(taskId, "try again", "append", 5)).toBe("conflict");
  // A retired request stays stale even after its old deadline passed: it can never become live again.
  s.clock.now += TWO_HOURS + 1;
  expect(await s.controller.answer("req-1", "allow", 3, digest, { via: "page" })).toEqual({ rejected: "stale" });
  expect(s.calls).toEqual(["cancel"]);
});

test("S5: a yes after an interrupt steer is rejected and the executor sees only the steer", async () => {
  const s = await setup();
  const taskId = await s.startTask();
  await s.request(taskId);
  const digest = await s.digestOf();

  expect(await s.controller.steer(taskId, "stop and fix the parser", "interrupt", 3)).toBe("received");
  expect(s.calls).toEqual(["steer interrupt stop and fix the parser"]);
  expect((await s.requestRow("req-1"))?.status).toBe("invalidated");
  // A steer is not a state change: the task still waits for the owner, at the same revision.
  expect(await s.taskRow(taskId)).toEqual({ state: "waiting_user", revision: 3 });

  expect(await s.controller.answer("req-1", "allow", 3, digest, { via: "page" })).toEqual({ rejected: "stale" });
  expect(s.calls).toEqual(["steer interrupt stop and fix the parser"]);
});

test("S3: a stale revision or a finished task makes a steer a conflict and sends nothing", async () => {
  const s = await setup();
  const taskId = await s.startTask();

  expect(await s.controller.steer(taskId, "one more thing", "append", 1)).toBe("conflict");
  expect(s.calls).toEqual([]);
  expect((await s.events(taskId)).filter((event) => event.kind === "steer")).toEqual([]);

  // The completion the steer was racing arrives first and bumps the revision.
  await s.controller.record(taskId, { type: "result", ok: true, text: "checks pass", costUsd: 0.01 });
  expect(await s.taskRow(taskId)).toEqual({ state: "completed", revision: 3 });
  expect(await s.controller.steer(taskId, "one more thing", "append", 3)).toBe("conflict");
  expect(await s.controller.steer(taskId, "one more thing", "append", 2)).toBe("conflict");
  expect(s.calls).toEqual([]);

  // An append steer on a running task is sent, and its event is the advice the task received.
  const running = await s.startTask("session-1:call-2");
  expect(await s.controller.steer(running, "also update the docs", "append", 2)).toBe("received");
  expect(s.calls).toEqual(["steer append also update the docs"]);
  const steer = (await s.events(running)).find((event) => event.kind === "steer");
  expect(JSON.parse(steer?.payload ?? "{}")).toEqual({
    type: "steer",
    text: "also update the docs",
    mode: "append",
    result: "received",
  });
});

test("a steer before the handle is registered is pending, and a request_key delivers it once", async () => {
  const s = await setup();
  const taskId = await s.startTask();
  s.handles.delete(taskId);

  expect(await s.controller.steer(taskId, "first", "append", 2, "session-1:call-9")).toBe("pending");
  expect(s.calls).toEqual([]);
  // The same request_key returns the first result even after the task is over: no second send.
  await s.controller.record(taskId, { type: "result", ok: true, text: "checks pass", costUsd: 0 });
  expect(await s.controller.steer(taskId, "first", "append", 2, "session-1:call-9")).toBe("pending");
  expect((await s.events(taskId)).filter((event) => event.kind === "steer")).toHaveLength(1);
  expect(s.calls).toEqual([]);
});

test("answer approves one revision, returns the task to running and rejects the wrong revision", async () => {
  const s = await setup();
  const taskId = await s.startTask();
  await s.request(taskId);
  const digest = await s.digestOf();

  expect(await s.controller.answer("req-1", "allow", 2, digest, { via: "page" })).toEqual({ rejected: "stale" });
  expect(s.calls).toEqual([]);

  expect(await s.controller.answer("req-1", "allow", 3, digest, { via: "page" })).toBe("approved");
  expect(await s.requestRow("req-1")).toMatchObject({ status: "approved", answered_at: s.clock.now });
  expect(await s.taskRow(taskId)).toEqual({ state: "running", revision: 4 });
  expect(s.calls).toEqual(["answer req-1 allow"]);

  // The same yes again approves nothing.
  expect(await s.controller.answer("req-1", "allow", 3, digest, { via: "page" })).toEqual({ rejected: "stale" });
  expect(s.calls).toEqual(["answer req-1 allow"]);
});

test("a denied request denies the parked call and returns the task to running", async () => {
  const s = await setup();
  const taskId = await s.startTask();
  await s.request(taskId);
  const digest = await s.digestOf();

  expect(await s.controller.answer("req-1", "deny", 3, digest, { via: "voice", heardText: "不行" })).toBe("denied");
  expect(await s.taskRow(taskId)).toEqual({ state: "running", revision: 4 });
  expect(s.calls).toEqual(["answer req-1 deny"]);
});

test("an id that names none of several pending requests is ambiguous, a lone unknown id is unknown", async () => {
  const s = await setup();
  const taskId = await s.startTask();
  await s.request(taskId, "req-1");
  await s.request(taskId, "req-2");
  // The digest the page was shown for req-2; req-9 names no request, so its digest is never read.
  const digest = await s.digestOf("req-2");

  expect(await s.controller.answer("req-9", "allow", 4, digest, { via: "page" })).toEqual({ rejected: "ambiguous" });
  expect(await s.controller.answer("req-2", "allow", 4, digest, { via: "page" })).toBe("approved");
  expect(await s.controller.answer("req-9", "allow", 4, digest, { via: "page" })).toEqual({ rejected: "unknown" });
  expect(s.calls).toEqual(["answer req-2 allow"]);
});

test("invalidate retires the requests older than a revision and leaves the newer alone", async () => {
  const s = await setup();
  const taskId = await s.startTask();
  await s.request(taskId, "req-1");

  await s.approvals.invalidate(taskId, 3);
  expect((await s.requestRow("req-1"))?.status).toBe("pending");

  await s.approvals.invalidate(taskId, 4);
  expect((await s.requestRow("req-1"))?.status).toBe("invalidated");
  expect((await s.requestRow("req-1"))?.answered_at).toBe(s.clock.now);
});

test("cancel before the handle exists still records the request; unknown tasks are refused", async () => {
  const s = await setup();
  const taskId = await s.startTask();
  s.handles.delete(taskId);

  expect(await s.controller.cancel(taskId, "owner changed their mind")).toBe("cancel_requested");
  expect(await s.taskRow(taskId)).toEqual({ state: "cancel_requested", revision: 3 });
  expect(s.calls).toEqual([]);
  expect(await s.controller.cancel("t-missing", "nothing")).toEqual({ refused: "unknown task t-missing" });
});

test("an approval row keeps the whole command and speaks it whole, with no cut (d-approval-1)", async () => {
  const s = await setup();
  const taskId = await s.startTask();
  const command = `say -v Tingting -o /tmp/out.aac --file-format=m4af ${"a".repeat(600)}`;

  const prompt = await s.request(taskId, "req-1", { command });

  const row = await s.requestRow("req-1");
  expect(row?.input_redacted).toBe(JSON.stringify({ command }));
  expect(row?.input_redacted?.length).toBeGreaterThan(600);
  expect(row?.input_redacted).not.toContain("…");
  expect(prompt).toContain(command);
  expect(prompt).not.toContain("…");
  // The card ends with the command's last characters, then the question: nothing of it is cut.
  expect(prompt?.endsWith(`${command.slice(-20)}"}. Allow or deny?`)).toBe(true);
});

test("an uncut approval input still hides a secret key at depth (d-approval-1)", async () => {
  const s = await setup();
  const taskId = await s.startTask();
  const command = `curl -H "Authorization: Bearer ${"b".repeat(600)}"`;

  await s.request(taskId, "req-1", { command, nested: { apiKey: "x" } });

  const row = await s.requestRow("req-1");
  expect(JSON.parse(row?.input_redacted ?? "")).toEqual({
    command,
    nested: { apiKey: "[redacted]" },
  });
});

test("a verdict row keeps the 240-character cut of the same command (d-approval-1)", async () => {
  const s = await setup();
  const taskId = await s.startTask();
  const command = `echo ${"a".repeat(600)}`;

  await s.approvals.recordVerdict(taskId, {
    type: "verdict",
    layer: "rule",
    tool: "Bash",
    input: { command },
    verdict: "ask",
    reason: "unsupported shell syntax",
  });

  const row = await s.db.database.get<{ input_redacted: string }>(
    "SELECT input_redacted FROM ha_verdicts WHERE task = ?",
    taskId,
  );
  // The record keeps today's cut: the retained 240 characters, then "…".
  expect(row?.input_redacted).toBe(JSON.stringify({ command: `${command.slice(0, 240)}…` }));
});
