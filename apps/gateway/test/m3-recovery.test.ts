// Recovery at startup (m3-recovery c-b): a "yes" that arrives after a restart (S5's second half, i46),
// and a page that disconnects while a task runs and reconnects into the snapshot (S7's page half).
// The rows are built with the m2 fixture (`test/m2-fixture.ts`); the "restart" is a fresh controller,
// bridge and handle registry over the same database, which is all a new process really has. No child
// is spawned, no pid is signalled and no provider is reached.

import { expect, test } from "bun:test";
import { Approvals } from "../src/agent/approvals";
import { Questions } from "../src/agent/questions";
import { recoverTasks, type RecoverDeps } from "../src/agent/recover";
import { SqliteTaskController } from "../src/agent/tasks";
import type { TaskView } from "../src/agent/tools";
import type { ExecutorKind } from "../src/executor";
import type { StartTaskParams, TaskHandle } from "../src/executor/types";
import { startVoiceLoop } from "../src/voice-loop";
import { fakeConversation, fakeStt, fakeTts, FakeClock, openPage, testOwnerTurns } from "./harness";
import { KEYS, NOW, ROOT, QUIET, setup, stream, until, type Setup } from "./m2-fixture";

/**
 * A restart: a fresh controller, bridge and handle registry over the same database, the deps
 * `recoverTasks` takes. `sleep` never resolves, so the resumed session's cap poll is never taken.
 */
const restart = (s: Setup) => {
  const handles = new Map<string, TaskHandle>();
  const calls: string[] = [];
  const streams: ReturnType<typeof stream>[] = [];
  const controller = new SqliteTaskController({
    database: s.db.database,
    root: ROOT,
    now: () => NOW,
    handles,
    launch: async () => {},
    run: async () => ({ exitCode: 0, output: "" }),
  });
  const approvals = new Approvals({ database: s.db.database, now: () => NOW, quiet: QUIET, approvalMinutes: 120 });
  const questions = new Questions({ database: s.db.database, now: () => NOW, quiet: QUIET, handles });
  const startExecutor = (_kind: ExecutorKind, _params: StartTaskParams): TaskHandle => {
    const next = stream(calls);
    streams.push(next);
    return next.handle;
  };
  const deps: RecoverDeps = {
    database: s.db.database,
    controller,
    approvals,
    questions,
    handles,
    now: () => NOW,
    startExecutor,
    sleep: () => new Promise<void>(() => {}),
    root: ROOT,
  };
  return { controller, approvals, handles, calls, streams, deps };
};

/**
 * The row a kill leaves: a task waiting for an approval, with the session and the request of the
 * process that died. Returns the task id, the prompt and the revision `answer` must be called with.
 */
const waitingTask = async (s: Setup) => {
  const taskId = await s.started();
  // The executor accepted the task, so a stored session exists and recovery resumes rather than fails.
  await s.controller.record(taskId, { type: "init", sessionId: "session-1" });
  const prompt = await s.request(taskId, "req-1");
  const view = await s.controller.view(taskId);
  // The digest the view showed: `answer` takes it and nothing else (i42).
  if (view?.digest === undefined) throw new Error("no digest on the waiting view");
  return { taskId, prompt, revision: view.revision, digest: view.digest };
};

test("S5 after a restart: a yes on the request the old process parked is expired and answers nothing", async () => {
  const s = await setup();
  try {
    const { taskId, revision, digest } = await waitingTask(s);
    expect(await s.taskRow(taskId)).toMatchObject({ state: "waiting_user" });

    // The restart: the parked `canUseTool` of the first process is gone, so recovery retires the
    // request before the stored session is resumed (i46).
    const restarted = restart(s);
    const summary = await recoverTasks(restarted.deps);

    expect(summary).toMatchObject({ resumed: 1, expired: 0 });
    const request = await s.db.database.get<{ status: string; action_digest: string }>(
      "SELECT status, action_digest FROM ha_requests WHERE id = ?",
      "req-1",
    );
    expect(request).toMatchObject({ status: "expired", action_digest: digest });

    // The owner says yes to the question they heard: nobody is left to receive it.
    expect(await restarted.controller.answer("req-1", "allow", revision, digest, { via: "page" })).toEqual({
      rejected: "expired",
    });
    expect(restarted.calls).toEqual([]);
    // The row was not approved either: the "yes" changed nothing about the request or the task.
    expect(
      await s.db.database.get<{ status: string }>("SELECT status FROM ha_requests WHERE id = ?", "req-1"),
    ).toMatchObject({ status: "expired" });

    // The resumed session asks again, with an id of its own: only that one is answerable.
    restarted.streams[0]?.push({
      type: "approval_request",
      requestId: "req-2",
      tool: "Bash",
      input: { command: "bun test" },
    });
    await until(async () => (await s.controller.view(taskId))?.requestId === "req-2");
    expect(await restarted.controller.view(taskId)).toMatchObject({
      state: "waiting_user",
      requestId: "req-2",
    });
    expect(restarted.calls).toEqual([]);
  } finally {
    await s.close();
  }
});

test("S5 after a restart: a request whose deadline passed answers expired", async () => {
  const s = await setup();
  try {
    const { taskId, revision, digest } = await waitingTask(s);
    // Two hours passed while nothing was running: the deadline is the old process's.
    await s.db.database.run("UPDATE ha_requests SET expires_at = ? WHERE id = ?", NOW - 1, "req-1");

    const restarted = restart(s);
    const summary = await recoverTasks(restarted.deps);

    expect(summary).toMatchObject({ expired: 1 });
    expect(await restarted.controller.answer("req-1", "allow", revision, digest, { via: "page" })).toEqual({ rejected: "expired" });
    expect(restarted.calls).toEqual([]);
    expect(
      await s.db.database.get<{ status: string }>("SELECT status FROM ha_requests WHERE id = ?", "req-1"),
    ).toMatchObject({ status: "expired" });
    expect((await s.controller.view(taskId))?.state).not.toBe("running");
  } finally {
    await s.close();
  }
});

test("a restart with a host_exec tool_use in flight parks the task in needs_attention and resumes nothing", async () => {
  const s = await setup();
  try {
    const taskId = await s.started();
    await s.controller.record(taskId, { type: "init", sessionId: "session-1" });
    // The gateway died after the call was asked and before its result: the command may have run.
    const input = { command: "mo clean --dry-run", argv: ["mo", "clean", "--dry-run"], cwd: "/tmp/x", reason: "check" };
    await s.controller.record(taskId, { type: "tool_use", id: "tool-1", tool: "host_exec", input });
    expect(await s.taskRow(taskId)).toMatchObject({ state: "running" });

    const restarted = restart(s);
    const summary = await recoverTasks(restarted.deps);

    expect(summary).toMatchObject({ needsAttention: 1, resumed: 0 });
    expect(await s.taskRow(taskId)).toMatchObject({ state: "needs_attention" });
    // No executor was started for it, so nothing reran.
    expect(restarted.streams).toEqual([]);
    expect(restarted.calls).toEqual([]);
  } finally {
    await s.close();
  }
});

test("a disconnect runs no second task and cancels nothing; the reconnect's first state is the snapshot", async () => {
  const s = await setup();
  const clock = new FakeClock(new Date(NOW).toISOString());
  const llm = fakeConversation();
  const stt = fakeStt();
  const tts = fakeTts(clock);
  const loop = startVoiceLoop({
    env: KEYS,
    database: s.db.database,
    conversation: llm.conversation,
    ownerTurns: testOwnerTurns({ conversation: llm.conversation, clock }),
    controller: s.controller,
    approvals: s.approvals,
    port: 0,
    mockDelayMs: 0,
    clock,
    speech: { stt: stt.create, transcribe: async () => ({ empty: "dropped", spokenMs: 0 }), tts: tts.synthesize },
  });
  const page = await openPage(clock, loop);
  try {
    await page.until(() => loop.state().voice === "IDLE", "the page's turn");

    // One task runs, then waits for an answer whose notification the owner has not acknowledged.
    const taskId = await s.started();
    await s.controller.record(taskId, { type: "init", sessionId: "session-1" });
    await s.controller.record(taskId, { type: "progress", text: "editing src/a.ts" });
    const prompt = await s.request(taskId, "req-1");
    await s.controller.notify(taskId, "approval_needed", prompt, "req-1");
    const view = await s.controller.view(taskId);
    const revision = (await s.taskRow(taskId))?.revision ?? 0;
    const events = await s.events(taskId);

    // The page goes away (a reload, a closed tab, a lost Wi-Fi): only its Turn is dropped.
    page.close();
    await page.until(() => page.ws.readyState === WebSocket.CLOSED, "the socket to close");
    expect(await s.taskRow(taskId)).toMatchObject({ state: "waiting_user", revision });
    expect(await s.events(taskId)).toEqual(events);
    expect(await s.taskCount()).toBe(1);
    // No channel reached the executor.
    expect(s.calls).toEqual([]);

    // The page comes back: its first state message is the whole picture, read from the rows.
    const back = await openPage(clock, loop);
    try {
      await back.until(() => back.received.length > 0, "the first state message");
      const first = back.received[0];
      expect(first?.type).toBe("state");
      const task = (first?.tasks as TaskView[])[0];
      expect(task).toMatchObject({
        taskId,
        state: "waiting_user",
        revision,
        latestEvidence: "approval requested: Bash",
        latestEvidenceAt: NOW,
        requestId: "req-1",
        digest: view?.digest,
      });
      expect(first?.requests).toMatchObject([{ requestId: "req-1", taskId, prompt }]);
      // The notification was never acknowledged, so it is still the owner's to hear.
      expect(first?.notifications).toMatchObject([{ taskId, kind: "approval_needed", requestId: "req-1" }]);
    } finally {
      back.close();
    }
  } finally {
    page.close();
    await loop.stop();
    await s.close();
  }
});
