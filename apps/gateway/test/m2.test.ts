// The integration scenarios S1-S5 and S10 of docs/phase-1.md section 5, on the real SQLite
// controller, the real approvals bridge and the real tool set. Caller: `bun test`. The executor is a
// scripted event stream (`startTask` is injected), the launch only records, the checks are a fake
// runner: no child is spawned, no provider is reached and no repository is touched.
//
// The last test wires the same controller into `startVoiceLoop`: the page's status view carries the
// pending `ha_requests` row and the scheduler speaks the approval (issue i15). The fixture itself
// lives in `test/m2-fixture.ts`, which `test/m2-reach.test.ts` shares.

import { expect, test } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { actionDigest, Approvals } from "../src/agent/approvals";
import { driveTask } from "../src/agent/run-task";
import { SqliteTaskController } from "../src/agent/tasks";
import { createTaskTools } from "../src/agent/tools";
import type { TaskHandle } from "../src/executor/types";
import { openDb } from "../src/db/open";
import { startVoiceLoop, type VoiceLoop } from "../src/voice-loop";
import { QUIET_TAIL_MS } from "../src/voice/scheduler";
import { fakeConversation, fakeStt, fakeTts, FakeClock, openPage, testOwnerTurns } from "./harness";
import {
  api,
  ARGS,
  context,
  KEYS,
  NOW,
  outputText,
  ROOT,
  QUIET,
  setup,
  START,
  TWO_HOURS,
  until,
} from "./m2-fixture";

test("S1: one repeated start_task call returns the first result and writes one task row", async () => {
  const s = await setup();
  try {
    const [startTask] = createTaskTools(s.controller, "session-1");
    const first = outputText(await startTask.execute(ARGS, api("call-7"), context));
    const repeat = outputText(await startTask.execute(ARGS, api("call-7"), context));

    // The same receipt both times (k-cmd-1).
    expect(first).toBe("applied: task ".concat((await s.controller.view())?.taskId ?? "", " started."));
    expect(repeat).toBe(first);
    expect(await s.taskCount()).toBe(1);
    expect(s.launched).toHaveLength(1);
    expect(await s.directories()).toBe(1);
  } finally {
    await s.close();
  }
});

test("S2: a second start_task while the first runs is applied, and both tasks are active (k-cmd-1)", async () => {
  const s = await setup();
  try {
    const [startTask] = createTaskTools(s.controller, "session-1");
    await startTask.execute(ARGS, api("call-1"), context);
    const taskId = (await s.controller.view())?.taskId ?? "";
    await s.controller.record(taskId, { type: "init", sessionId: "session-1" });
    expect(await s.taskRow(taskId)).toMatchObject({ state: "running" });

    const second = outputText(await startTask.execute({ ...ARGS, title: "天气" }, api("call-2"), context));
    const secondId = (await s.db.database.get<{ id: string }>("SELECT id FROM ha_tasks WHERE id != ?", taskId))?.id ?? "";
    expect(second).toBe(`applied: task ${secondId} started ("天气").`);
    const active = await s.db.database.all<{ id: string }>(
      "SELECT id FROM ha_tasks WHERE state NOT IN ('completed', 'failed', 'cancelled', 'needs_attention')",
    );
    expect(active.map((row) => row.id).sort()).toEqual([taskId, secondId].sort());
    expect(s.launched).toHaveLength(2);
  } finally {
    await s.close();
  }
});

test("S10: a cwd outside the agent home is refused with the home named, and starts nothing", async () => {
  const s = await setup();
  try {
    const [startTask] = createTaskTools(s.controller, "session-1");
    const output = outputText(
      await startTask.execute({ ...ARGS, cwd: "/" }, api("call-1"), context),
    );

    expect(output).toBe(`refused: cwd / is outside your run directory ${realpathSync(ROOT)}`);
    expect(await s.taskCount()).toBe(0);
    expect(await s.directories()).toBe(0);
    expect(s.launched).toHaveLength(0);
    expect(await s.controller.view()).toBeUndefined();
  } finally {
    await s.close();
  }
});

test("i32, i33: the status view names the pending request with its revision and digest, and only that digest approves", async () => {
  const s = await setup();
  try {
    const taskId = await s.started();
    await s.controller.record(taskId, { type: "init", sessionId: "session-1" });
    const prompt = await s.request(taskId);

    // The question the page shows and the row the owner answers are the same one; the revision
    // and digest are the extra fields ui-protocol v1's approval command must pass back.
    expect(await s.controller.requests()).toMatchObject([{ requestId: "req-1", taskId, prompt, revision: 3 }]);
    const view = await s.controller.view();
    expect(view).toMatchObject({ taskId, state: "waiting_user", revision: 3, requestId: "req-1" });
    expect(view?.digest).toBe(
      actionDigest({ tool: "Bash", input: { command: "bun test" }, taskId, taskRevision: 3 }),
    );

    const [, getTaskStatus] = createTaskTools(s.controller, "session-1");
    const status = outputText(await getTaskStatus.execute({}, api("call-2"), context));
    expect(status).toContain(`Pending approval: request_id=req-1, digest=${view?.digest}.`);

    // A digest of some other action approves nothing and reaches no parked call. The voice answer
    // of s-oral-3 passes the digest the same way the page does (i42).
    expect(
      await s.controller.answer("req-1", "allow", 3, "0".repeat(64), { via: "page" }),
    ).toEqual({ rejected: "stale" });
    expect(s.calls).toEqual([]);
    expect(await s.taskRow(taskId)).toMatchObject({ state: "waiting_user" });

    // The digest the status view showed approves exactly this request.
    expect(await s.controller.answer("req-1", "allow", 3, view?.digest ?? "", { via: "page" })).toBe(
      "approved",
    );
    expect(s.calls).toEqual(["answer req-1 allow"]);
    expect(await s.taskRow(taskId)).toMatchObject({ state: "running" });
  } finally {
    await s.close();
  }
});

test("S3: a steer that races the completion is a conflict and the executor is not steered", async () => {
  const s = await setup();
  try {
    const taskId = await s.started();
    const drive = driveTask(s.deps, taskId);
    // The driver reads the row before it starts the executor, so the stream appears a tick later.
    await until(() => s.streams.length === 1);
    s.stream.push({ type: "init", sessionId: "session-1" });
    await until(async () => (await s.taskRow(taskId))?.state === "running");
    const revision = (await s.taskRow(taskId))?.revision;

    // The completion the steer was racing arrives first and ends the task.
    s.stream.push({ type: "result", ok: true, text: "checks pass", costUsd: 0.02 });
    await drive;
    expect(await s.taskRow(taskId)).toMatchObject({ state: "completed" });

    expect(await s.controller.steer(taskId, "one more file", "append", revision ?? 0)).toBe("conflict");
    // The driver's own cancel after the result (i36) is the only call: no steer reached the executor.
    expect(s.calls).toEqual(["cancel"]);
    expect((await s.events(taskId)).filter((event) => event.kind === "steer")).toEqual([]);
  } finally {
    await s.close();
  }
});

test("S4: events after a cancel are stored late, the task stays cancelled and nothing is said", async () => {
  const s = await setup();
  try {
    const taskId = await s.started();
    const drive = driveTask(s.deps, taskId);
    await until(() => s.streams.length === 1);
    s.stream.push({ type: "init", sessionId: "session-1" });
    await until(async () => (await s.taskRow(taskId))?.state === "running");

    expect(await s.controller.cancel(taskId, "wrong project")).toBe("cancel_requested");
    expect(s.calls).toEqual(["cancel"]);
    s.stream.push({ type: "progress", text: "one more file" });
    // The executor's own failure confirms the cancel; it is not the task's failure.
    s.stream.push({ type: "result", ok: false, text: "interrupted", costUsd: 0 });
    await drive;

    expect(await s.taskRow(taskId)).toMatchObject({ state: "cancelled" });
    expect((await s.events(taskId)).map((event) => [event.kind, event.late])).toEqual([
      ["created", 0],
      ["init", 0],
      ["progress", 1],
      ["result", 1],
    ]);
    // The cancelled task is the owner's own stop: no notification, no announcement.
    expect(s.announced).toEqual([]);
    expect(await s.db.database.all("SELECT id FROM ha_notifications")).toEqual([]);
  } finally {
    await s.close();
  }
});

test("S5: a yes after expiry is refused, and a restart-shaped reopen reaches no executor", async () => {
  const directory = mkdtempSync(join(tmpdir(), "ha-m2-"));
  const path = join(directory, "homeagent.sqlite");
  let taskId = "";
  let digest = "";
  try {
    const first = await setup({ db: await openDb(path) });
    try {
      taskId = await first.started();
      await first.controller.record(taskId, { type: "init", sessionId: "session-1" });
      await first.request(taskId);
      digest = (await first.controller.view())?.digest ?? "";

      // Past the deadline: the request expires, the task needs attention, the parked call is denied.
      first.clock.now += TWO_HOURS + 1;
      expect(await first.approvals.expireDue(first.clock.now)).toEqual([{ requestId: "req-1", taskId }]);
      expect(first.calls).toEqual(["answer req-1 deny"]);

      expect(await first.controller.answer("req-1", "allow", 3, digest, { via: "page" })).toEqual({ rejected: "expired" });
      expect(first.calls).toEqual(["answer req-1 deny"]);
      expect(await first.taskRow(taskId)).toMatchObject({ state: "needs_attention" });
    } finally {
      await first.close();
    }

    // A restart: a new controller and a new bridge over the same file, holding no handle from before.
    const second = await setup({ db: await openDb(path) });
    try {
      expect(await second.controller.answer("req-1", "allow", 3, digest, { via: "page" })).toEqual({ rejected: "expired" });
      expect(second.calls).toEqual([]);
      expect(await second.taskRow(taskId)).toMatchObject({ state: "needs_attention" });
      expect(await second.controller.view(taskId)).toMatchObject({ state: "needs_attention" });
    } finally {
      await second.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("i15: the real controller's pending approval reaches the page and the scheduler speaks it", async () => {
  const clock = new FakeClock();
  const db = await openDb(":memory:");
  const stt = fakeStt();
  const tts = fakeTts(clock);
  const llm = fakeConversation();
  const controller = new SqliteTaskController({
    database: db.database,
    root: ROOT,
    now: () => clock.now(),
    launch: async () => {},
  });
  const approvals = new Approvals({ database: db.database, now: () => clock.now(), quiet: QUIET, approvalMinutes: 120 });
  const handle: TaskHandle = {
    events: (async function* () {})(),
    steer: async () => {},
    cancel: async () => {},
    answer: () => {},
    sessionId: undefined,
  };
  const loop: VoiceLoop = startVoiceLoop({
    env: KEYS,
    database: db.database,
    conversation: llm.conversation,
    ownerTurns: testOwnerTurns({ conversation: llm.conversation, clock }),
    controller,
    approvals,
    port: 0,
    mockDelayMs: 0,
    clock,
    speech: { stt: stt.create, transcribe: async () => ({ empty: "dropped", spokenMs: 0 }), tts: tts.synthesize },
  });
  const page = await openPage(clock, loop);
  try {
    await page.until(() => loop.state().voice === "IDLE", "the page's turn");
    const started = await controller.start({ requestKey: "session-1:call-1", ...START });
    if ("refused" in started) throw new Error(started.refused);
    const event = {
      type: "approval_request" as const,
      requestId: "req-1",
      tool: "Bash",
      input: { command: "bun deploy" },
    };
    await controller.record(started.taskId, event);
    const prompt = await approvals.register(started.taskId, event, { handle });
    if (prompt === undefined) throw new Error("expected an owner approval");
    await controller.notify(started.taskId, "approval_needed", prompt, "req-1");

    // The page's status view carries the pending `ha_requests` row, not an empty list (issue i15).
    await page.until(
      () =>
        page.received.some(
          (message) =>
            message.type === "state" &&
            (message.requests as unknown[] | undefined)?.length === 1,
        ),
      "the state view with its request",
    );
    const state = page.received.filter((message) => message.type === "state").at(-1)!;
    expect(state.requests).toMatchObject([{ requestId: "req-1", taskId: started.taskId, prompt }]);
    expect((state.tasks as { state: string }[])[0]?.state).toBe("waiting_user");

    // The approval is spoken through the scheduler as the host's own ask (i79): fixed lines in
    // the config's default language, from the notification `notify` wrote, and no model call.
    await clock.advance(QUIET_TAIL_MS + 100);
    await page.until(() => tts.texts.some((text) => text.startsWith("需要你批准：")), "the host's approval ask");
    expect(tts.texts).toEqual(["需要你批准：bun deploy。", "说「可以」或「不行」。"]);
    expect(llm.announcements).toHaveLength(0);

    // Two hours later the expiry loop closes it, and the owner hears that once. The page stays
    // connected the whole time: an idle voice connection is never closed.
    const requestAt = clock.now();
    await clock.advance(TWO_HOURS - 60_000);
    await clock.advance(requestAt + TWO_HOURS + QUIET_TAIL_MS + 2000 - clock.now());
    await page.until(() => llm.announcements.length === 1, "the expiry announcement");
    expect(llm.announcements[0]![0]).toMatchObject({ kind: "failed", taskId: started.taskId });
    // The page sees the request gone: expired, not left pending for a yes.
    await page.until(
      () =>
        ((page.received.filter((message) => message.type === "state").at(-1)?.requests as
          | unknown[]
          | undefined) ?? []).length === 0,
      "the state view without its request",
    );
  } finally {
    page.close();
    await loop.stop();
    await db.close();
  }
});
