// The write grant on the task side (s-sbx-2): the card the owner answers, what the answer does to
// the task and to the row, the refusal line of a path that can never be granted, and the audit
// line of every grant. Against a real SQLite file in a temp dir, with a fake handle; no executor,
// no sandbox, no network. Caller: `bun test`.

import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db/open";
import type { AnswerOutcome, TaskHandle } from "../src/executor/types";
import type { QuietHours } from "../src/reach/quiet";
import { FIXED_LINES } from "../src/voice/fixed-lines";
import { Approvals } from "../src/agent/approvals";
import { SqliteTaskController } from "../src/agent/tasks";

const ROOT = "/tmp";
const QUIET: QuietHours = { start: "23:00", end: "08:00", timeZone: "America/Toronto" };

/** 2026-11-05 19:00Z is 14:00 in Toronto: outside quiet hours. */
const START = Date.parse("2026-11-05T19:00:00Z");
const TWO_HOURS = 2 * 60 * 60 * 1000;
/** The path the task wants to write: outside its worktree, grantable. */
const PATH = "/tmp/demo-outside/notes.txt";

type Stage = { stage: string; fields: Record<string, unknown> };

const setup = async () => {
  const directory = mkdtempSync(join(tmpdir(), "ha-grant-"));
  const db = await openDb(join(directory, "homeagent.sqlite"));
  const clock = { now: START };
  const handles = new Map<string, TaskHandle>();
  const stages: Stage[] = [];
  const answers: { requestId: string; decision: string }[] = [];
  /** What the executor did with the answer; a test may make the host refuse the path. */
  let outcome: AnswerOutcome | undefined;
  const handle: TaskHandle = {
    events: (async function* () {})(),
    steer: async () => {},
    cancel: async () => {},
    answer: (requestId, decision) => {
      answers.push({ requestId, decision });
      return outcome ?? { outcome: decision === "allow" ? "allowed" : "denied", path: PATH };
    },
    sessionId: undefined,
  };
  const controller = new SqliteTaskController({
    database: db.database,
    root: ROOT,
    now: () => clock.now,
    launch: async () => {},
    handles,
    language: () => "en",
    onStage: (stage, fields) => stages.push({ stage, fields: fields ?? {} }),
  });
  const approvals = new Approvals({
    database: db.database,
    now: () => clock.now,
    quiet: QUIET,
    approvalMinutes: 120,
    language: () => "en",
    onStage: (stage, fields) => stages.push({ stage, fields: fields ?? {} }),
  });

  /** A running task with one live handle. */
  const startTask = async () => {
    const result = await controller.start({
      requestKey: "session-1:call-1",
      objective: "write the notes",
      constraints: [],
      acceptance: [],
    });
    if ("refused" in result) throw new Error(result.refused);
    await controller.record(result.taskId, { type: "init", sessionId: "session-1" });
    handles.set(result.taskId, handle);
    return result.taskId;
  };

  /** The write grant the executor asks for: the card the owner answers. */
  const grantRequest = async (taskId: string, requestId = "req-1") => {
    const event = {
      type: "approval_request" as const,
      requestId,
      tool: "write",
      input: { path: PATH, writeGrant: { path: PATH, scope: "task" } },
    };
    await controller.record(taskId, event);
    return approvals.register(taskId, event, { handle });
  };

  const taskRow = (taskId: string) =>
    db.database.get<{ state: string; revision: number }>("SELECT state, revision FROM ha_tasks WHERE id = ?", taskId);
  const requestRow = (requestId: string) =>
    db.database.get<{ status: string; kind: string; spoken_prompt: string; input_redacted: string | null; answered_via: string | null }>(
      "SELECT status, kind, spoken_prompt, input_redacted, answered_via FROM ha_requests WHERE id = ?",
      requestId,
    );
  const digestOf = async (requestId = "req-1") => {
    const row = await db.database.get<{ action_digest: string }>(
      "SELECT action_digest FROM ha_requests WHERE id = ?",
      requestId,
    );
    if (row === undefined) throw new Error(`request ${requestId} not found`);
    return row.action_digest;
  };
  /** The audit lines of the grants, in the order they were written. */
  const grants = () => stages.filter((line) => line.stage === "write_grant");

  return { db, clock, controller, approvals, handles, stages, answers, handle, startTask, grantRequest, taskRow, requestRow, digestOf, grants };
};

type Setup = Awaited<ReturnType<typeof setup>>;

test("a write grant asks its own question: the owner is told which path the task wants", async () => {
  const s = await setup();
  const taskId = await s.startTask();

  const prompt = await s.grantRequest(taskId);

  expect(prompt).toBe(`Task ${taskId} wants to write ${PATH}. Allow or deny?`);
  expect(await s.requestRow("req-1")).toMatchObject({ kind: "write_grant", status: "pending" });
  expect(await s.taskRow(taskId)).toMatchObject({ state: "waiting_user" });
  // The path is data: the line shows it, and nothing else of the input.
  expect(prompt).not.toContain("writeGrant");
});

test("the refusal line is fixed in both languages and names the path", () => {
  expect(FIXED_LINES.en.writeRefused("t-1", "/tmp/x")).toBe(
    "Task t-1 wanted to write /tmp/x. That path can never be granted.",
  );
  expect(FIXED_LINES.zh.writeRefused("t-1", "/tmp/x")).toContain("/tmp/x");
  expect(FIXED_LINES.zh.writeRefused("t-1", "/tmp/x")).toContain("t-1");
  expect(FIXED_LINES.en.writeGrantAsk("t-1", "/tmp/x")).toContain("wants to write /tmp/x");
  expect(FIXED_LINES.zh.writeGrantAsk("t-1", "/tmp/x")).toContain("/tmp/x");
});

test("an allowed grant is granted, and the audit line names the task, the path and the channel", async () => {
  const s = await setup();
  const taskId = await s.startTask();
  await s.grantRequest(taskId);
  const digest = await s.digestOf();

  expect(await s.controller.answer("req-1", "allow", 3, digest, { via: "telegram" })).toBe("approved");
  expect(await s.requestRow("req-1")).toMatchObject({ status: "approved", answered_via: "telegram" });
  expect(await s.taskRow(taskId)).toMatchObject({ state: "running" });
  expect(s.grants()).toEqual([
    { stage: "write_grant", fields: { task: taskId, path: PATH, outcome: "granted", via: "telegram" } },
  ]);
});

test("a denied grant ends in needs_attention, and no path is granted", async () => {
  const s = await setup();
  const taskId = await s.startTask();
  await s.grantRequest(taskId);
  const digest = await s.digestOf();

  expect(await s.controller.answer("req-1", "deny", 3, digest, { via: "voice", heardText: "no" })).toBe("denied");
  expect(await s.requestRow("req-1")).toMatchObject({ status: "denied", answered_via: "voice" });
  expect(await s.taskRow(taskId)).toMatchObject({ state: "needs_attention" });
  // The executor heard the denial, and nothing was allowed.
  expect(s.answers).toEqual([{ requestId: "req-1", decision: "deny" }]);
  expect(s.grants()).toEqual([
    { stage: "write_grant", fields: { task: taskId, path: PATH, outcome: "denied", via: "voice" } },
  ]);
});

test("a grant the host refuses at the owner boundary is refused, never approved", async () => {
  const s = await setup();
  const taskId = await s.startTask();
  await s.grantRequest(taskId);
  const digest = await s.digestOf();
  // The path changed while the owner was reading the card: the host refuses it now.
  s.handle.answer = (requestId, decision) => {
    s.answers.push({ requestId, decision });
    return { outcome: "refused", path: PATH };
  };

  expect(await s.controller.answer("req-1", "allow", 3, digest, { via: "page" })).toBe("refused");
  expect(await s.requestRow("req-1")).toMatchObject({ status: "refused" });
  expect(await s.taskRow(taskId)).toMatchObject({ state: "needs_attention" });
  expect(s.grants()).toEqual([
    { stage: "write_grant", fields: { task: taskId, path: PATH, outcome: "refused", via: "page" } },
  ]);
});

test("a grant nobody answers runs out: the task needs attention and no path is granted", async () => {
  const s = await setup();
  const taskId = await s.startTask();
  await s.grantRequest(taskId);

  s.clock.now += TWO_HOURS + 1;
  expect(await s.approvals.expireDue(s.clock.now)).toEqual([{ requestId: "req-1", taskId }]);
  expect(await s.requestRow("req-1")).toMatchObject({ status: "expired" });
  expect(await s.taskRow(taskId)).toMatchObject({ state: "needs_attention" });
  expect(s.answers).toEqual([{ requestId: "req-1", decision: "deny" }]);
  expect(s.grants()).toEqual([
    { stage: "write_grant", fields: { task: taskId, path: PATH, outcome: "expired", via: "timeout" } },
  ]);
  // A late "yes" approves nothing.
  const digest = await s.digestOf();
  expect(await s.controller.answer("req-1", "allow", 3, digest, { via: "page" })).toEqual({ rejected: "expired" });
});

test("a grant asked at night waits for the morning, and the night ends in needs_attention", async () => {
  const s = await setup();
  const taskId = await s.startTask();
  // 2026-11-06T04:10:00Z is 23:10 EST: inside the quiet hours.
  s.clock.now = Date.parse("2026-11-06T04:10:00Z");
  await s.grantRequest(taskId);

  // The deadline is after the quiet hours end plus the approval window: 10:00.
  const row = await s.db.database.get<{ expires_at: number }>("SELECT expires_at FROM ha_requests WHERE id = 'req-1'");
  expect(row?.expires_at).toBe(Date.parse("2026-11-06T15:00:00Z"));
  // Nobody answered during the night: the task waits.
  expect(await s.taskRow(taskId)).toMatchObject({ state: "waiting_user" });
  expect(await s.approvals.expireDue(Date.parse("2026-11-06T14:59:00Z"))).toEqual([]);

  s.clock.now = Date.parse("2026-11-06T15:00:00Z");
  expect(await s.approvals.expireDue(s.clock.now)).toEqual([{ requestId: "req-1", taskId }]);
  expect(await s.taskRow(taskId)).toMatchObject({ state: "needs_attention" });
  expect(s.grants().map((line) => line.fields.outcome)).toEqual(["expired"]);
});
