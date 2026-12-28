// s-stall-1 / s-prog-2: a running task whose executor goes silent is not stopped: the owner is asked
// (the time cap's flow) whether to keep waiting. Keep waiting restarts the clock; stop, or no answer
// in ten minutes, parks the task in `needs_attention` with its session kept. Time in `waiting_user`
// never counts. s-prog-1: a pending tool call (the executor's live record) sets the limit, and its
// output starts the clock over. Caller: `bun test`; the executor is a fake and the clock is the
// fixture's injected one.

import { expect, test } from "bun:test";
import { readHistory } from "./history";
import { running, setup, until, ROOT, START, TEN_MINUTES, type RequestRow } from "./run-task-fixture";
import { driveTask, TIME_CAP_MS } from "./run-task";
import { STALL_MS, TOOL_STALL_MS } from "./stall";

type S = Awaited<ReturnType<typeof setup>>;

/** The owner's answer to the open time-cap row (a stall ask uses the same row). */
const answerCap = async (s: S, taskId: string, decision: "allow" | "deny") => {
  const row = (await s.capRow(taskId)) as RequestRow;
  const task = await s.taskRow(taskId);
  return s.controller.answer(row.id, decision, task.revision, row.action_digest, { via: "page" });
};
const asked = (s: S, taskId: string) => until(async () => (await s.capRow(taskId)) !== undefined);

const SECOND = 1000;
const MINUTE = 60 * SECOND;

test("a silent executor is asked about, in the owner's language, not interrupted", async () => {
  const s = await setup();
  const { taskId, drive } = await running(s);

  await s.asleep();
  await s.advance(STALL_MS);
  await asked(s, taskId);
  expect(await s.taskRow(taskId)).toMatchObject({ state: "waiting_user" });
  expect(s.calls).toEqual([]);
  const notifications = await s.db.database.all<{ kind: string; payload: string }>(
    "SELECT kind, payload FROM ha_notifications WHERE task = ?",
    taskId,
  );
  expect(notifications.map((row) => row.kind)).toEqual(["approval_needed"]);
  expect(notifications[0]!.payload).toContain("no new output for 15 min");

  // Keep waiting: the task runs on, and the clock starts over (no second ask 14 minutes later).
  expect(await answerCap(s, taskId, "allow")).toBe("approved");
  expect(await s.taskRow(taskId)).toMatchObject({ timeout_at: START + TIME_CAP_MS });
  await s.asleep();
  await s.advance(SECOND * 3);
  await s.asleep();
  await s.advance(STALL_MS - 4 * SECOND);
  expect(await s.taskRow(taskId)).toMatchObject({ state: "running", timeout_at: START + TIME_CAP_MS });
  // The hour counts running time only (k-taskcap-1): the clock paused at the stall ask and ran again from the
  // first tick after the allow, three seconds later, so the hour ends three seconds past the old deadline.
  await s.liveAdvance(START + TIME_CAP_MS - s.clock.now);
  expect(await s.capRow(taskId)).toMatchObject({ status: "approved" });
  await s.liveAdvance(3 * SECOND);
  expect(await s.capRow(taskId)).toMatchObject({ status: "pending", spoken_prompt: expect.stringContaining("one more hour") });
  const history = await readHistory(s.db.database, s.clock.now, "America/Toronto", ROOT);
  expect(history.approvals.map(({ decision, command, risk }) => ({ decision, command, risk }))).toEqual([
    { decision: "pending", command: "", risk: "normal" }, { decision: "allow", command: "", risk: "normal" },
  ]);
  s.stream.push({ type: "result", ok: true, text: "done", costUsd: 0 });
  await drive;
  expect(await s.taskRow(taskId)).toMatchObject({ state: "completed" });
});

test("stop: the task is interrupted and kept in needs_attention with its session", async () => {
  const s = await setup();
  const { taskId, drive } = await running(s);
  await s.asleep();
  await s.advance(STALL_MS);
  await asked(s, taskId);

  await answerCap(s, taskId, "deny");
  await s.asleep();
  await s.advance(SECOND * 3);
  await drive;
  expect(await s.taskRow(taskId)).toMatchObject({ state: "needs_attention", session_id: "session-1" });
  expect(s.calls.filter((call) => !call.startsWith("answer "))).toEqual(["steer interrupt ", "cancel"]);
  const kinds = await s.db.database.all<{ kind: string; payload: string }>(
    "SELECT kind, payload FROM ha_notifications WHERE task = ? ORDER BY rowid",
    taskId,
  );
  expect(kinds.map((row) => row.kind)).toEqual(["approval_needed", "failed"]);
  expect(kinds[1]!.payload).toContain("was stopped: no new output for a long time");
  expect(kinds[1]!.payload).toContain("Ran 15 min");
});

test("no answer in ten minutes stops it the same way", async () => {
  const s = await setup();
  const { taskId, drive } = await running(s);
  await s.asleep();
  await s.advance(STALL_MS);
  await asked(s, taskId);

  await s.asleep();
  await s.advance(TEN_MINUTES + SECOND);
  await drive;
  expect(await s.taskRow(taskId)).toMatchObject({ state: "needs_attention", session_id: "session-1" });
  expect(s.calls).toEqual(["steer interrupt ", "cancel"]);
});

test("fifteen silent minutes in waiting_user trigger nothing", async () => {
  const s = await setup();
  const { taskId, drive } = await running(s);

  // The task is parked on the owner's answer: an executor this quiet is the normal case.
  s.stream.push({ type: "approval_request", requestId: "req-1", tool: "Bash", input: { command: "bun test" } });
  await until(async () => (await s.taskRow(taskId)).state === "waiting_user");
  const waiting = await s.taskRow(taskId);
  const request = (await s.requestRow("req-1")) as RequestRow;

  // Fifteen quiet minutes, looked at on three ticks: each one skips the clock.
  for (let tick = 0; tick < 3; tick += 1) {
    await s.asleep();
    await s.advance(STALL_MS / 3);
  }
  expect(s.calls).toEqual([]);
  expect(await s.taskRow(taskId)).toMatchObject({ state: "waiting_user" });

  // The session is intact: the owner's answer still continues the task the ordinary way.
  expect(
    await s.controller.answer("req-1", "allow", waiting.revision, request.action_digest, { via: "page" }),
  ).toBe("approved");
  s.stream.push({ type: "result", ok: true, text: "done", costUsd: 0 });
  await drive;
  expect(await s.taskRow(taskId)).toMatchObject({ state: "completed" });
});

test("a bash call with a timeout of 1100 s is not asked about at 15 minutes, only at 1160 s", async () => {
  const s = await setup();
  const { taskId, drive } = await running(s);

  // The call began (the wire sets the record; no task event says so): the next tick starts its clock.
  s.stream.live.tools = [{ id: "call-1", kind: "bash", startedAt: s.clock.now, timeoutS: 1100 }];
  s.stream.live.moves += 1;
  await s.asleep();
  await s.advance(SECOND);

  await s.asleep();
  await s.advance(16 * MINUTE);
  expect(s.calls).toEqual([]);
  await s.asleep();
  await s.advance(1160 * SECOND - 16 * MINUTE - 1);
  expect(s.calls).toEqual([]);
  await s.asleep();
  await s.advance(1);
  await asked(s, taskId);
  expect(await s.taskRow(taskId)).toMatchObject({ state: "waiting_user" });
  expect(await answerCap(s, taskId, "allow")).toBe("approved");

  s.stream.push({ type: "result", ok: true, text: "done", costUsd: 0 });
  await drive;
});

test("a pending call with no timeout (sleep 960) is asked about at 45 minutes, not at 16", async () => {
  const s = await setup();
  const { taskId, drive } = await running(s);
  s.stream.live.tools = [{ id: "call-1", kind: "bash", startedAt: s.clock.now }];
  s.stream.live.moves += 1;
  await s.asleep();
  await s.advance(SECOND);

  await s.asleep();
  await s.advance(TOOL_STALL_MS - 1);
  expect(s.calls).toEqual([]);
  await s.asleep();
  await s.advance(1);
  await asked(s, taskId);
  expect(await answerCap(s, taskId, "allow")).toBe("approved");

  s.stream.push({ type: "result", ok: true, text: "done", costUsd: 0 });
  await drive;
});

test("a tool that keeps printing is never asked about", async () => {
  const s = await setup();
  const { taskId, drive } = await running(s);
  s.stream.live.tools = [{ id: "call-1", kind: "bash", startedAt: s.clock.now, timeoutS: 1100 }];
  s.stream.live.moves += 1;

  // A new line every 15 minutes for 45 (the hour's cap is another test's business): each tick sees
  // the record moved, so the 1160 s the call may be silent never runs out.
  for (let line = 0; line < 3; line += 1) {
    await s.asleep();
    await s.advance(15 * MINUTE);
    s.stream.live.line = `tick ${line}`;
    s.stream.live.moves += 1;
  }
  expect(s.calls).toEqual([]);
  expect(await s.taskRow(taskId)).toMatchObject({ state: "running" });

  s.stream.push({ type: "result", ok: true, text: "done", costUsd: 0 });
  await drive;
});

test("a routine is never asked: its silence ends it by policy", async () => {
  const s = await setup();
  const result = await s.controller.start({
    requestKey: "routine:stall", objective: "review",
    constraints: [], acceptance: [], startedVia: "routine",
  });
  if ("refused" in result) throw new Error(result.refused);
  const drive = driveTask(s.deps, result.taskId);
  await until(() => s.started.length === 1);
  s.stream.push({ type: "init", sessionId: "session-1" });
  await until(async () => (await s.taskRow(result.taskId)).state === "running");
  await s.asleep();
  await s.advance(STALL_MS);
  await drive;
  expect(await s.taskRow(result.taskId)).toMatchObject({ state: "failed" });
  const rows = await s.db.database.all<{ kind: string }>(
    "SELECT kind FROM ha_notifications WHERE task = ?",
    result.taskId,
  );
  expect(rows.map((row) => row.kind)).toEqual(["failed"]);
});

test("k-execstream-1: an executor with no live record names its open call in the silence and on the stop card", async () => {
  const s = await setup();
  // Claude Code keeps no live record: the driver reads the open call from the event log instead.
  const start = s.deps.startExecutor;
  s.deps.startExecutor = (kind, params) => {
    const { live: _live, ...handle } = start(kind, params);
    return handle;
  };
  const { taskId, drive } = await running(s);
  s.stream.push({ type: "tool_use", id: "toolu_1", tool: "Bash", input: { command: "npm run build" } });
  await until(async () => (await s.events(taskId)).some((row) => row.kind === "tool_use"));
  await s.asleep();
  await s.advance(STALL_MS);
  await asked(s, taskId);
  expect(s.stages.find((line) => line.stage === "task_stall")?.fields).toEqual({
    task: taskId, silentMs: STALL_MS, tool: "Bash", toolUseId: "toolu_1", toolOpenMs: STALL_MS,
  });

  await answerCap(s, taskId, "deny");
  await s.asleep();
  await s.advance(SECOND * 3);
  await drive;
  const row = await s.db.database.get<{ stop_note: string | null }>("SELECT stop_note FROM ha_tasks WHERE id = ?", taskId);
  expect(row?.stop_note).toContain("Bash");
});
