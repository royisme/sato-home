// Recovery paths against crash rows; no process is spawned or signalled.
import { expect, test } from "bun:test";
import { recoverTasks } from "./recover";
import { ASKED, ASKED_EXPIRES, START, HOUR, PID, START_OF_PID, until, setup, snapshot } from "./recover-fixture";

test("a leftover executor whose start time still matches has its group killed", async () => {
  const s = await setup();
  const taskId = await s.insertTask({
    state: "needs_attention",
    executor_pid: PID,
    executor_pgid: PID,
    executor_pid_start: START_OF_PID,
  });
  s.alive.add(PID);
  s.startTimes.set(PID, START_OF_PID);

  const summary = await s.recover();

  expect(s.killed).toEqual([PID]);
  expect(summary).toEqual({ killed: 1, resumed: 0, needsAttention: 0, failed: 0, expired: 0, held: 0 });
  // The numbers that named the killed process are gone; the task itself is untouched.
  expect(await s.row(taskId)).toMatchObject({
    state: "needs_attention",
    revision: 1,
    executor_pid: null,
    executor_pgid: null,
    executor_pid_start: null,
  });
});

test("a recycled pid is not killed, only forgotten", async () => {
  const s = await setup();
  // The pid is alive, but it is another process now: a different start time; the next row has no
  // start time at all, as `ps` reports for a pid that died in between.
  const recycled = await s.insertTask({
    state: "needs_attention",
    executor_pid: PID,
    executor_pgid: PID,
    executor_pid_start: START_OF_PID,
  });
  const gone = await s.insertTask({
    state: "needs_attention",
    executor_pid: PID + 1,
    executor_pgid: PID + 1,
    executor_pid_start: START_OF_PID,
  });
  s.alive.add(PID);
  s.alive.add(PID + 1);
  s.startTimes.set(PID, "Thu  5 Nov 11:30:00 2026");

  const summary = await s.recover();

  expect(s.killed).toEqual([]);
  expect(summary.killed).toBe(0);
  expect(await s.row(recycled)).toMatchObject({
    executor_pid: null,
    executor_pgid: null,
    executor_pid_start: null,
  });
  expect(await s.row(gone)).toMatchObject({ executor_pid: null, executor_pgid: null });
});

test("an in-flight tool call goes to needs_attention, starts no executor and is said (s-silent-1)", async () => {
  const s = await setup();
  const taskId = await s.insertTask({
    state: "running",
    session_id: "session-1",
    in_flight_tool_seq: 3,
  });
  await s.insertToolUse(taskId, 3, "Bash");

  const summary = await s.recover();

  expect(summary).toMatchObject({ needsAttention: 1, resumed: 0, killed: 0 });
  // Never resumed and never rerun: the tool may have run, so the owner decides what is next.
  expect(s.started).toHaveLength(0);
  const row = await s.row(taskId);
  expect(row).toMatchObject({ state: "needs_attention", revision: 2, in_flight_tool_seq: 3 });
  // The evidence names the tool call, so the owner is not asked about "something".
  expect(row?.last_evidence_text).toContain("tool call 3 (Bash)");
  expect(row?.last_evidence_text).toContain("no result");
  // The park itself is notified: one failed row, and nothing else is said.
  expect(await s.notifications()).toHaveLength(1);
  expect(await s.notifications()).toMatchObject([{ task: taskId, kind: "failed" }]);
  expect((await s.notifications())[0]?.payload).toContain("tool call 3 (Bash)");
});

test("a stored session is resumed with its own id, and its events reach the task", async () => {
  const s = await setup();
  const taskId = await s.insertTask({ state: "running", session_id: "session-1" });
  s.startTimes.set(PID, START_OF_PID);
  s.alive.add(PID);

  const summary = await s.recover();

  expect(summary).toMatchObject({ resumed: 1, killed: 0, needsAttention: 0 });
  expect(s.started).toHaveLength(1);
  expect(s.started[0]).toMatchObject({
    resumeSessionId: "session-1",
    cwd: `/tmp/demo-wt/${taskId}`,
    objective: "Resumed after a restart. Context:\nObjective: fix the failing check",
    constraints: ["no new dependencies"],
    acceptance: ["bun test passes"],
  });
  // The state asks for the resume; the init event is what says the executor accepted it.
  expect(await s.row(taskId)).toMatchObject({ state: "recovering", revision: 2 });
  expect(s.handles.get(taskId)).toBe(s.streams[0]?.handle);
  // The resumed child's pid is stored with its start time, so the next restart can find it.
  await until(async () => (await s.row(taskId))?.executor_pid_start === START_OF_PID);
  expect(await s.row(taskId)).toMatchObject({ executor_pid: PID, executor_pgid: PID });

  s.streams[0]?.push({ type: "init", sessionId: "session-1" });
  await until(async () => (await s.row(taskId))?.state === "running");
  expect((await s.events(taskId)).map((event) => event.kind)).toEqual(["init"]);

  s.streams[0]?.push({ type: "result", ok: true, text: "one test fixed", costUsd: 0.02 });
  // The resumed session's result runs `finish`: the owner hears about it through a notification.
  await until(async () => (await s.notifications()).length === 1);
  expect(await s.notifications()).toMatchObject([{ task: taskId, kind: "completed" }]);
  expect((await s.notifications())[0]?.payload).toContain("one test fixed");
  expect(s.handles.has(taskId)).toBe(false);
});

test("a resume uses the row's stored executor kind, not today's config", async () => {
  const s = await setup();
  const taskId = await s.insertTask({ state: "running", executor: "codex", session_id: "session-1" });
  await s.recover();

  expect(s.startedKinds).toEqual(["codex"]);
  expect(s.started[0]).toMatchObject({ resumeSessionId: "session-1" });
  s.streams[0]?.push({ type: "result", ok: true, text: "done", costUsd: 0 });
  await until(async () => (await s.row(taskId))?.state === "completed");
});

test("a resume that fails before onSpawn waits for the owner, with no pid left (i61)", async () => {
  const s = await setup();
  const taskId = await s.insertTask({
    state: "running",
    session_id: "session-1",
    executor_pid: PID,
    executor_pgid: PID,
    executor_pid_start: START_OF_PID,
  });
  s.alive.add(PID);
  s.startTimes.set(PID, START_OF_PID);
  // The resume cannot even spawn, and its error text is longer than the 200 chars the row holds.
  const failure = new Error(`pi could not start: ${"x".repeat(250)}`);
  s.deps.startExecutor = () => {
    throw failure;
  };
  s.clock.now += HOUR;

  const summary = await recoverTasks(s.deps);

  // The leftover executor of the previous process is killed and forgotten all the same.
  expect(summary).toMatchObject({ killed: 1, resumed: 1 });
  await until(async () => (await s.row(taskId))?.state === "needs_attention");
  const row = await s.row(taskId);
  expect(row).toMatchObject({
    state: "needs_attention",
    // `running` was revision 1 and the resume's `recovering` 2, so the failure's state is 3.
    revision: 3,
    session_id: "session-1",
    last_evidence_at: s.clock.now,
    executor_pid: null,
    executor_pgid: null,
    executor_pid_start: null,
  });
  // The evidence is the error, cut to 200 chars: the owner reads why, not a wall of it.
  expect(row?.last_evidence_text).toBe(failure.message.slice(0, 200));
  // Not a failed task: no result event, no handle, and the session stays for the next resume.
  expect((await s.events(taskId)).map((event) => event.kind)).toEqual([]);
  expect(s.handles.has(taskId)).toBe(false);
  // The park itself is said: one failed notification, and nothing else (s-silent-1).
  expect(await s.notifications()).toHaveLength(1);
  expect(await s.notifications()).toMatchObject([{ task: taskId, kind: "failed" }]);
  expect((await s.notifications())[0]?.payload).toContain("pi could not start");
});

test("a resumed session registers its approval request and a result finishes the task", async () => {
  const s = await setup();
  const taskId = await s.insertTask({ state: "running", session_id: "session-1" });
  s.startTimes.set(PID, START_OF_PID);
  await s.recover();

  s.streams[0]?.push({
    type: "approval_request", requestId: "req-1", tool: "Bash", input: { command: "bun test" },
  });
  await until(async () => (await s.row(taskId))?.state === "waiting_user");
  // The pair: the event first, then the request row the owner answers (with its digest).
  expect((await s.events(taskId)).map((event) => event.kind)).toEqual(["approval_request"]);
  expect(await s.request("req-1")).toMatchObject({ status: "pending", answered_at: null });

  s.streams[0]?.push({ type: "result", ok: true, text: "done", costUsd: 0 });
  await until(async () => (await s.row(taskId))?.state === "completed");
  await until(async () => (await s.notifications()).length === 2);
  expect(await s.row(taskId)).toMatchObject({ state: "completed" });
  expect((await s.notifications()).map((one) => one.kind)).toEqual(["approval_needed", "completed"]);
});

test("a starting task with no session fails and the owner is told why", async () => {
  const s = await setup();
  const taskId = await s.insertTask({ state: "starting" });

  const summary = await s.recover();

  expect(summary).toMatchObject({ failed: 1, resumed: 0 });
  expect(s.started).toHaveLength(0);
  expect(await s.row(taskId)).toMatchObject({ state: "failed" });
  expect((await s.events(taskId)).map((event) => event.kind)).toEqual(["result"]);
  const [notification] = await s.notifications();
  expect(notification).toMatchObject({ task: taskId, kind: "failed" });
  expect(notification?.payload).toContain("the task never started before the restart");
});

test("a request past its deadline is expired at startup", async () => {
  const s = await setup();
  const taskId = await s.insertTask({ state: "waiting_user", session_id: "session-1" });
  s.startTimes.set(PID, START_OF_PID);
  const requestId = await s.insertRequest(taskId, { expiresAt: START - 1 });

  const summary = await s.recover();

  expect(summary.expired).toBe(1);
  expect(await s.request(requestId)).toMatchObject({ status: "expired", answered_at: START });
});

test("a request still pending on a task that needs attention is invalidated", async () => {
  const s = await setup();
  const attention = await s.insertTask({ state: "running", session_id: "session-1", in_flight_tool_seq: 3 });
  await s.insertToolUse(attention, 3, "Write");
  const neverStarted = await s.insertTask({ state: "starting" });
  const first = await s.insertRequest(attention, { expiresAt: START + HOUR });
  const second = await s.insertRequest(neverStarted, { kind: "time_cap", expiresAt: START + HOUR });

  const summary = await s.recover();

  expect(summary).toMatchObject({ needsAttention: 1, failed: 1, expired: 0 });
  expect(await s.request(first)).toMatchObject({ status: "invalidated", answered_at: START });
  expect(await s.request(second)).toMatchObject({ status: "invalidated", answered_at: START });
});

test("terminal tasks are left alone", async () => {
  const s = await setup();
  for (const state of ["completed", "failed", "cancelled"]) {
    await s.insertTask({
      state, session_id: "session-1", in_flight_tool_seq: 3,
      executor_pid: PID, executor_pgid: PID, executor_pid_start: START_OF_PID,
    });
  }
  s.alive.add(PID);
  s.startTimes.set(PID, START_OF_PID);
  const before = await snapshot(s);

  const summary = await s.recover();

  expect(summary).toEqual({ killed: 0, resumed: 0, needsAttention: 0, failed: 0, expired: 0, held: 0 });
  expect(s.started).toHaveLength(0);
  expect(s.killed).toEqual([]);
  expect(await snapshot(s)).toEqual(before);
});

test("a second call right after changes nothing", async () => {
  const s = await setup();
  const leftover = await s.insertTask({
    state: "needs_attention", executor_pid: PID, executor_pgid: PID, executor_pid_start: START_OF_PID,
  });
  const attention = await s.insertTask({ state: "running", session_id: "session-1", in_flight_tool_seq: 3 });
  await s.insertToolUse(attention, 3, "Bash");
  const resumed = await s.insertTask({ state: "running", session_id: "session-2" });
  s.startTimes.set(PID, START_OF_PID);
  s.alive.add(PID);
  await s.insertRequest(leftover, { expiresAt: START - 1 });
  await s.insertRequest(resumed, { expiresAt: START + HOUR });

  const first = await s.recover();
  expect(first).toMatchObject({ killed: 1, needsAttention: 1, resumed: 1, expired: 1 });
  const before = await snapshot(s);

  const second = await s.recover();

  expect(second).toEqual({ killed: 0, resumed: 0, needsAttention: 0, failed: 0, expired: 0, held: 0 });
  expect(await snapshot(s)).toEqual(before);
  expect(s.started).toHaveLength(1);
  expect(s.killed).toEqual([PID]);
});

test("a kill-and-resume starts the resumed session with its recap", async () => {
  const s = await setup();
  const taskId = await s.insertTask({
    state: "running", session_id: "session-1", executor_pid: PID,
    executor_pgid: PID, executor_pid_start: START_OF_PID,
  });
  s.startTimes.set(PID, START_OF_PID);
  s.alive.add(PID);
  await s.insertToolUse(taskId, 2, "Bash");
  await s.insertToolResult(taskId, 3, "1 test passed");
  await s.insertSteer(taskId, 4, "also fix the lint warnings", Date.parse("2026-11-05T14:01:00"));
  const startExecutor = s.deps.startExecutor;
  s.deps.startExecutor = (kind, params) => {
    expect(s.killed).toEqual([PID]);
    return startExecutor(kind, params);
  };

  const summary = await s.recover();

  expect(summary).toMatchObject({ killed: 1, resumed: 1 });
  expect(s.started[0]?.objective).toBe([
    "Resumed after a restart. Context:",
    "Objective: fix the failing check",
    'Last tool call: Bash {"command":"bun test"}',
    "Last tool result: 1 test passed",
    "Owner's words:",
    '- "also fix the lint warnings"',
    "Stopped at 2026-11-05 14:01.",
  ].join("\n"));
  expect(s.calls).toEqual([]);
  // The stored objective stays the owner's original objective.
  expect(await s.db.database.get("SELECT objective FROM ha_tasks WHERE id = ?", taskId)).toEqual({
    objective: "fix the failing check",
  });
  s.streams[0]?.push({ type: "init", sessionId: "session-1" });
  s.streams[0]?.push({ type: "result", ok: true, text: "done", costUsd: 0 });
  await until(async () => (await s.row(taskId))?.state === "completed");
});

test("a resumed session carries the task's own objective beside the recap, for the reviewer (s-rev-1)", async () => {
  const s = await setup();
  const taskId = await s.insertTask({ state: "running", session_id: "session-1" });
  s.startTimes.set(PID, START_OF_PID);
  s.alive.add(PID);
  await s.insertToolUse(taskId, 2, "Bash");
  await s.insertToolResult(taskId, 3, "1 test passed");

  await s.recover();

  // The recap is the prompt and holds the last tool call and result; the reviewer reads the other.
  expect(s.started[0]?.objective).toContain("Last tool result: 1 test passed");
  expect(s.started[0]?.originalObjective).toBe("fix the failing check");
  s.streams[0]?.push({ type: "init", sessionId: "session-1" });
  s.streams[0]?.push({ type: "result", ok: true, text: "done", costUsd: 0 });
  await until(async () => (await s.row(taskId))?.state === "completed");
});

test("a task the startup expiry just moved to needs_attention is not resumed (i58)", async () => {
  const s = await setup();
  const taskId = await s.insertTask({ state: "waiting_user", session_id: "session-1" });
  const requestId = await s.insertRequest(taskId, { expiresAt: START - 1 });

  const summary = await s.recover();

  expect(summary).toMatchObject({ expired: 1, resumed: 0, needsAttention: 0 });
  expect(s.started).toHaveLength(0);
  expect(await s.request(requestId)).toMatchObject({ status: "expired" });
  expect(await s.row(taskId)).toMatchObject({ state: "needs_attention" });
});

test("a stale pending request is settled as expired before the resume", async () => {
  const s = await setup();
  const taskId = await s.insertTask({ state: "waiting_user", session_id: "session-1" });
  const stale = await s.insertRequest(taskId, { expiresAt: START + HOUR });
  const secondStale = await s.insertRequest(taskId, { kind: "time_cap" });
  const startExecutor = s.deps.startExecutor;
  const atStart: ReturnType<typeof s.request>[] = [];
  s.deps.startExecutor = (kind, params) => {
    atStart.push(s.request(stale), s.request(secondStale));
    return startExecutor(kind, params);
  };

  const summary = await s.recover();

  expect(summary).toMatchObject({ resumed: 1 });
  expect(await Promise.all(atStart)).toEqual([
    { status: "expired", answered_at: START }, { status: "expired", answered_at: START },
  ]);
  s.streams[0]?.push({
    type: "approval_request", requestId: "req-fresh", tool: "Bash", input: { command: "bun test" },
  });
  await until(async () => (await s.request("req-fresh"))?.status === "pending");
  await s.recover();
  expect(await s.request("req-fresh")).toMatchObject({ status: "pending" });
});

test("a task already needs_attention is not resumed even with a session and no in-flight tool", async () => {
  const s = await setup();
  const taskId = await s.insertTask({ state: "needs_attention", session_id: "session-1" });
  const before = await snapshot(s);
  expect((await s.recover()).resumed).toBe(0);
  expect(s.started).toHaveLength(0);
  expect((await s.row(taskId))?.state).toBe("needs_attention");
  expect(await snapshot(s)).toEqual(before);
});

test("the recap is sent exactly once even if the pass runs twice", async () => {
  const s = await setup();
  await s.insertTask({ state: "running", session_id: "session-1" });

  await s.recover();
  await s.recover();

  expect(s.started.map((params) => params.objective)).toEqual([
    "Resumed after a restart. Context:\nObjective: fix the failing check",
  ]);
  expect(s.calls).toEqual([]);
});

// k-askhold-1: an open ask_owner question is held over the restart, and settling it resumes the session.

test("a task waiting on its ask_owner question is held: row, request and silence unchanged", async () => {
  const s = await setup();
  const { taskId, requestId } = await s.insertAskCrash();

  const summary = await s.recover();

  expect(summary).toMatchObject({ held: 1, needsAttention: 0, resumed: 0 });
  expect(await s.row(taskId)).toMatchObject({ state: "waiting_user", revision: 2, in_flight_tool_seq: 1 });
  expect(await s.request(requestId)).toMatchObject({ status: "pending", answered_at: null });
  expect(s.started).toHaveLength(0);
  expect(await s.notifications()).toEqual([]);
  // The stand-in holds the question in the dead executor's place.
  expect(s.handles.has(taskId)).toBe(true);
});

test("held: the owner's words resume the stored session with the answer, and the task completes", async () => {
  const s = await setup();
  const { taskId } = await s.insertAskCrash();
  await s.recover();

  expect(await s.deps.questions.answerText(taskId, "upload it tonight", "telegram")).toBe("answered");
  await until(() => s.started.length === 1);

  expect(s.started[0]).toMatchObject({ resumeSessionId: "session-1", originalObjective: "fix the failing check" });
  expect(s.started[0]?.objective).toContain(
    `Your ask_owner call got no result because the gateway restarted. Its question: ${JSON.stringify(ASKED.question)}. Its result: The owner answered in their own words: upload it tonight`,
  );
  // The call has its result in the store: nothing is in flight any more.
  expect((await s.row(taskId))?.in_flight_tool_seq).toBeNull();
  s.streams[0]?.push({ type: "init", sessionId: "session-1" });
  s.streams[0]?.push({ type: "result", ok: true, text: "uploaded", costUsd: 0 });
  await until(async () => (await s.row(taskId))?.state === "completed");
});

test("held: a tap on the card made before the crash resumes the session with the option", async () => {
  const s = await setup();
  const { taskId, requestId, revision, digest } = await s.insertAskCrash();
  await s.recover();

  expect(await s.deps.questions.answer(requestId, "Upload", revision, digest, "telegram")).toBe("answered");
  await until(() => s.started.length === 1);

  expect(s.started[0]?.objective).toContain("The owner chose: Upload");
  expect(s.started).toHaveLength(1);
  expect((await s.row(taskId))?.state).toBe("running");
});

test("held: the question's clock resumes the session with no answer", async () => {
  const s = await setup();
  const { requestId } = await s.insertAskCrash();
  await s.recover();

  s.clock.now = ASKED_EXPIRES;
  await s.deps.approvals.expireDue(s.clock.now);
  await until(() => s.started.length === 1);

  expect(s.started[0]?.objective).toContain("Its result: No answer: decide yourself, or stop and say why");
  expect(await s.request(requestId)).toMatchObject({ status: "expired" });
});

test("held: an interrupt steer resumes the session with the steer, and retires the question", async () => {
  const s = await setup();
  const { taskId, requestId, revision } = await s.insertAskCrash();
  await s.recover();

  expect(await s.deps.controller.steer(taskId, "stop and check the disk first", "interrupt", revision)).toBe("received");
  await until(() => s.started.length === 1);

  expect(s.started[0]?.objective).toContain("stop and check the disk first");
  expect(s.started[0]?.objective).toContain("Its result: No answer");
  expect(await s.request(requestId)).toMatchObject({ status: "invalidated" });
});

test("held: an append steer starts nothing, and the later answer's first prompt carries it", async () => {
  const s = await setup();
  const { taskId, revision } = await s.insertAskCrash();
  await s.recover();

  expect(await s.deps.controller.steer(taskId, "use the small archive", "append", revision)).toBe("received");
  for (let round = 0; round < 20; round++) await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(s.started).toHaveLength(0);

  expect(await s.deps.questions.answerText(taskId, "go ahead", "telegram")).toBe("answered");
  await until(() => s.started.length === 1);
  expect(s.started[0]?.objective).toContain("use the small archive");
  expect(s.started[0]?.objective).toContain("The owner answered in their own words: go ahead");
});

test("held: a cancel ends the task and starts no executor", async () => {
  const s = await setup();
  const { taskId } = await s.insertAskCrash();
  await s.recover();

  expect(await s.deps.controller.cancel(taskId, "owner stop")).toBe("cancel_requested");
  await until(async () => (await s.row(taskId))?.state === "cancelled");

  expect(s.started).toHaveLength(0);
  await until(() => !s.handles.has(taskId));
});

test("a shell call and an ask_owner call both with no result still go to needs_attention", async () => {
  const s = await setup();
  const taskId = await s.insertTask({
    state: "waiting_user", revision: 2, session_id: "session-1", in_flight_tool_seq: 2,
  });
  await s.insertToolUse(taskId, 1, "bash");
  await s.insertToolUse(taskId, 2, "ask_owner", ASKED);
  const { requestId } = await s.insertQuestion(taskId, 2);

  const summary = await s.recover();

  expect(summary).toMatchObject({ held: 0, needsAttention: 1 });
  expect(await s.row(taskId)).toMatchObject({ state: "needs_attention" });
  expect(await s.request(requestId)).toMatchObject({ status: "invalidated" });
  expect(s.started).toHaveLength(0);
});

test("two pending questions still go to needs_attention", async () => {
  const s = await setup();
  const { taskId } = await s.insertAskCrash();
  await s.insertQuestion(taskId, 2);

  const summary = await s.recover();

  expect(summary).toMatchObject({ held: 0, needsAttention: 1 });
  expect(await s.row(taskId)).toMatchObject({ state: "needs_attention" });
  expect(s.started).toHaveLength(0);
});

test("a second pass right after a hold changes nothing and starts nothing", async () => {
  const s = await setup();
  await s.insertAskCrash();
  expect((await s.recover()).held).toBe(1);
  const before = await snapshot(s);

  const second = await s.recover();

  expect(second).toEqual({ killed: 0, resumed: 0, needsAttention: 0, failed: 0, expired: 0, held: 0 });
  expect(await snapshot(s)).toEqual(before);
  expect(s.started).toHaveLength(0);
});

test("a second restart while held holds the task again, and the old card still resumes it", async () => {
  const s = await setup();
  const { taskId, requestId, revision, digest } = await s.insertAskCrash();
  await s.recover();
  const before = await snapshot(s);
  // The next process starts with no handles; the rows are as the first hold left them.
  s.handles.clear();

  const summary = await s.recover();

  expect(summary).toMatchObject({ held: 1, needsAttention: 0, resumed: 0 });
  // Rows, request and notifications all as the first hold left them.
  expect(await snapshot(s)).toEqual(before);
  expect(await s.row(taskId)).toMatchObject({ state: "waiting_user", revision: 2 });
  expect(await s.request(requestId)).toMatchObject({ status: "pending" });
  expect(await s.notifications()).toEqual([]);
  expect(s.started).toHaveLength(0);
  expect(await s.deps.questions.answer(requestId, "Wait", revision, digest, "telegram")).toBe("answered");
  await until(() => s.started.length === 1);
  for (let round = 0; round < 20; round++) await new Promise<void>((resolve) => setTimeout(resolve, 0));
  // Exactly one start: the first process's stand-in is gone with its handles map.
  expect(s.started).toHaveLength(1);
  expect(s.started[0]?.objective).toContain("The owner chose: Wait");
  expect((await s.row(taskId))?.in_flight_tool_seq).toBeNull();
});

test("a parallel read that finished last cannot hide a pending ask_owner on a v35 task", async () => {
  const s = await setup();
  const { taskId } = await s.insertAskCrash();
  await s.insertToolUse(taskId, 3, "read");
  await s.insertToolResult(taskId, 4, "done");
  await s.db.database.run("UPDATE ha_tasks SET in_flight_tool_seq = NULL");
  expect(await s.recover()).toMatchObject({ held: 1, resumed: 0, needsAttention: 0 });
  expect(s.started).toHaveLength(0);
});

test("a parallel read cannot hide unfinished bash, even if a late result exists", async () => {
  const s = await setup();
  const taskId = await s.insertTask({ state: "running", session_id: "session-1" });
  await s.insertToolUse(taskId, 1, "bash");
  await s.insertToolResult(taskId, 2, "late");
  await s.db.database.run("UPDATE ha_task_events SET late = 1 WHERE seq = 2");
  await s.insertToolUse(taskId, 3, "read");
  await s.insertToolResult(taskId, 4, "done");
  expect(await s.recover()).toMatchObject({ held: 0, resumed: 0, needsAttention: 1 });
  expect(s.started).toHaveLength(0);
  expect((await s.row(taskId))?.last_evidence_text).toContain("bash");
});

test("an init separates sessions even when an earlier call never closed", async () => {
  const s = await setup();
  const taskId = await s.insertTask({ state: "running", session_id: "old" });
  await s.insertToolUse(taskId, 1, "bash");
  await s.deps.controller.record(taskId, { type: "init", sessionId: "new" });
  expect(await s.recover()).toMatchObject({ resumed: 1 });
  expect(s.started[0]?.resumeSessionId).toBe("new");
});

test.each(["ready", "sending"])("restart reconciles a committed %s answer exactly once", async (delivery) => {
  const s = await setup();
  const { taskId, requestId } = await s.insertAskCrash();
  await s.db.database.run(`UPDATE ha_requests SET status = 'answered', ask_delivery = ?, heard_text = 'Upload',
    ask_call_id = 'toolu-1', ask_use_seq = 1 WHERE id = ?`, delivery, requestId);
  await s.db.database.run("UPDATE ha_tasks SET state = 'running', revision = revision + 1");
  const summary = await s.recover();
  expect(await s.recover()).toMatchObject({ held: 0, resumed: 0, needsAttention: 0 });
  const request = await s.db.database.get("SELECT ask_delivery FROM ha_requests WHERE id = ?", requestId);
  if (delivery === "ready") {
    expect(summary).toMatchObject({ resumed: 1, held: 0 });
    expect(s.started).toHaveLength(1);
    expect(s.started[0]?.objective).toContain("Its result: The owner chose: Upload");
    expect(request).toEqual({ ask_delivery: "recorded" });
    expect((await s.events(taskId)).filter((event) => event.kind === "tool_result")).toHaveLength(1);
  } else {
    expect(summary).toMatchObject({ needsAttention: 1, resumed: 0 });
    expect(request).toEqual({ ask_delivery: "uncertain" });
    expect(await s.row(taskId)).toMatchObject({ state: "needs_attention" });
    expect(s.started).toHaveLength(0);
  }
});

test("a question bound to another tool call cannot hold or resume the task", async () => {
  const s = await setup();
  await s.insertAskCrash();
  await s.db.database.run("UPDATE ha_requests SET ask_call_id = 'other', ask_use_seq = 1");
  expect(await s.recover()).toMatchObject({ needsAttention: 1, held: 0, resumed: 0 });
  expect(s.started).toHaveLength(0);
});
