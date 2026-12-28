// S7 with a real orphan (m3-restart c-c): the executor child of a SIGKILLed homeagent process is a
// real process group of its own, so recovery's kill is proven against real `ps` and a real SIGKILL,
// not a recording of them. The "recycled pid" case is proven against a real live process whose stored
// start time no longer matches. The last test is the reach side across a restart: a pending result
// notification is announced once by the new process's contact task, never twice.
//
// The stand-in executor and the parent that dies are `test/fixtures/{stand-in,orphan-parent}.ts`; the
// m2 fixture supplies the controller, the notifier and the scripted sessions. No provider is reached,
// no model is called and every process this file starts is killed in a `finally`.

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { Approvals } from "../src/agent/approvals";
import { Questions } from "../src/agent/questions";
import { recoverTasks, type RecoverDeps } from "../src/agent/recover";
import { driveTask, processStartOf } from "../src/agent/run-task";
import { SqliteTaskController } from "../src/agent/tasks";
import type { ExecutorKind } from "../src/executor";
import type { StartTaskParams, TaskHandle } from "../src/executor/types";
import { openDb } from "../src/db/open";
import { createContactTask, type ContactCheckpoint, type ContactTask } from "../src/reach/contact";
import { createNotifier, type Notifier } from "../src/reach/notify";
import type { PresenceReading } from "../src/reach/presence";
import type { Notification } from "../src/types";
import { NOW, ROOT, QUIET, setup, stream, until, type Setup } from "./m2-fixture";

/**
 * A restart: a fresh controller, handle registry and deps over the same database, with the real
 * `killGroup`, `isAlive` and `processStart` (only `startTask` is scripted). `sleep` never resolves,
 * so the resumed session's cap poll is never taken and no timer is left behind.
 */
const restart = (s: Setup) => {
  const handles = new Map<string, TaskHandle>();
  const calls: string[] = [];
  const streams: ReturnType<typeof stream>[] = [];
  const starts: StartTaskParams[] = [];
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
  const startExecutor = (_kind: ExecutorKind, params: StartTaskParams): TaskHandle => {
    starts.push(params);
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
  return { controller, approvals, handles, calls, streams, starts, deps };
};

const PARENT = join(import.meta.dir, "fixtures/orphan-parent.ts");

type StandIn = { pid: number; pgid: number };

/** `process.kill(pid, 0)` in a try/catch, the way recovery asks whether a pid still exists. */
const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Poll a real process fact on real timers; a killed orphan is reaped a moment after its SIGKILL. */
const waitFor = async (reached: () => boolean, label: string) => {
  for (let round = 0; round < 400; round++) {
    if (reached()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${label}`);
};

/** The parent's one JSON line of real pids, read from its stdout. */
const firstLine = (parent: ChildProcess): Promise<string> =>
  new Promise((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => reject(new Error("the parent printed no pid in 10 s")), 10_000);
    parent.stdout?.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      const end = buffer.indexOf("\n");
      if (end === -1) return;
      clearTimeout(timer);
      resolve(buffer.slice(0, end));
    });
    parent.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    parent.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`the parent exited (${code}) before printing a pid`));
    });
  });

/** The parent that dies: it starts `count` stand-in executors in their own process groups. */
const orphanOf = async (count: number): Promise<{ parent: ChildProcess; standIns: StandIn[] }> => {
  const parent = spawn(process.execPath, [PARENT, String(count)], { stdio: ["ignore", "pipe", "pipe"] });
  const standIns = JSON.parse(await firstLine(parent)) as StandIn[];
  if (standIns.length !== count) throw new Error(`expected ${count} stand-ins, got ${standIns.length}`);
  return { parent, standIns };
};

/** Leave no process behind, whether the test passed or an assertion threw. */
const killGroupQuietly = (pgid: number) => {
  try {
    process.kill(-pgid, "SIGKILL");
  } catch {
    // Already gone: nothing to clean up.
  }
};

const pidColumns = (s: Setup, taskId: string) =>
  s.db.database.get<{ executor_pid: number | null; executor_pgid: number | null; executor_pid_start: string | null }>(
    "SELECT executor_pid, executor_pgid, executor_pid_start FROM ha_tasks WHERE id = ?",
    taskId,
  );

/** Store the numbers the old process saw, as `driveSession`'s `onSpawn` would have. */
const storePid = (s: Setup, taskId: string, standIn: StandIn, start: string) =>
  s.db.database.run(
    "UPDATE ha_tasks SET executor_pid = ?, executor_pgid = ?, executor_pid_start = ? WHERE id = ?",
    standIn.pid,
    standIn.pgid,
    start,
    taskId,
  );

test("S7 with real processes: the orphan group is killed, the pid cleared, the session resumed, the in-flight tool waits", async () => {
  // The controller refuses a second live task in one database (one write task at a time), so the two
  // tasks a restart meets live in their own databases. Both belong to the one parent that dies.
  const s = await setup();
  const tool = await setup();
  let parent: ChildProcess | undefined;
  let standIns: StandIn[] = [];
  try {
    // Two stand-in executors of one parent that is about to die by SIGKILL.
    ({ parent, standIns } = await orphanOf(2));
    for (const standIn of standIns) {
      await waitFor(() => isAlive(standIn.pid), `the stand-in ${standIn.pid} to exist`);
    }
    // The same numbers `onSpawn` stores: a real pid, its group, and the start time `ps` reports.
    const starts = standIns.map((standIn) => {
      const start = processStartOf(standIn.pid);
      expect(start).toBeDefined();
      return start!;
    });

    // The rows the old process left: one task with a stored session and no tool in flight, one with a
    // tool call whose result never arrived.
    const resumed = await s.started("session-1:call-1");
    await s.controller.record(resumed, { type: "init", sessionId: "session-1" });
    const interrupted = await tool.started("session-1:call-2");
    await tool.controller.record(interrupted, { type: "init", sessionId: "session-2" });
    await tool.controller.record(interrupted, {
      type: "tool_use",
      id: "tool-1",
      tool: "Bash",
      input: { command: "bun test" },
    });
    await storePid(s, resumed, standIns[0]!, starts[0]!);
    await storePid(tool, interrupted, standIns[1]!, starts[1]!);
    const eventsBefore = await tool.events(interrupted);
    // The sequence the tool call itself was stored under: what the evidence names after the restart.
    const inFlight = (
      await tool.db.database.get<{ in_flight_tool_seq: number | null }>(
        "SELECT in_flight_tool_seq FROM ha_tasks WHERE id = ?",
        interrupted,
      )
    )?.in_flight_tool_seq;
    expect(inFlight).not.toBeNull();

    // The parent dies the way a killed homeagent process does: SIGKILL, no cleanup.
    parent.kill("SIGKILL");
    await once(parent, "exit");
    // The executors are true orphans: nothing else was going to end them.
    for (const standIn of standIns) expect(isAlive(standIn.pid)).toBe(true);

    const restarted = restart(s);
    const summary = await recoverTasks(restarted.deps);
    const restartedTool = restart(tool);
    const toolSummary = await recoverTasks(restartedTool.deps);

    expect(summary).toMatchObject({ killed: 1, resumed: 1, needsAttention: 0, failed: 0 });
    expect(toolSummary).toMatchObject({ killed: 1, resumed: 0, needsAttention: 1, failed: 0 });
    // The groups are gone, not merely signalled: a reaped orphan needs a moment to disappear.
    for (const standIn of standIns) {
      await waitFor(() => !isAlive(standIn.pid), `the stand-in ${standIn.pid} to be gone`);
      expect(() => process.kill(standIn.pid, 0)).toThrow();
    }
    // The stored numbers no longer name anything, so the columns are cleared.
    expect(await pidColumns(s, resumed)).toEqual({
      executor_pid: null,
      executor_pgid: null,
      executor_pid_start: null,
    });
    expect(await pidColumns(tool, interrupted)).toEqual({
      executor_pid: null,
      executor_pgid: null,
      executor_pid_start: null,
    });

    // The stored session is resumed with the id the executor reported, and nothing is briefed again.
    expect(restarted.starts).toHaveLength(1);
    expect(restarted.starts[0]).toMatchObject({ resumeSessionId: "session-1" });
    expect(await s.taskRow(resumed)).toMatchObject({ state: "recovering" });

    // The tool without its result may have run: the task waits for the owner and nothing is rerun.
    const view = await restartedTool.controller.view(interrupted);
    expect(view).toMatchObject({ state: "needs_attention" });
    expect(view?.latestEvidence).toContain(`tool call ${inFlight} (Bash) has no result`);
    expect(await tool.events(interrupted)).toEqual(eventsBefore);
    expect(restartedTool.calls).toEqual([]);
  } finally {
    for (const standIn of standIns) killGroupQuietly(standIn.pgid);
    if (parent !== undefined && parent.exitCode === null && parent.signalCode === null) {
      parent.kill("SIGKILL");
    }
    await s.close();
    await tool.close();
  }
});

test("S7: a stored pid whose start time differs is another process and is not signalled", async () => {
  const s = await setup();
  let parent: ChildProcess | undefined;
  let standIns: StandIn[] = [];
  try {
    ({ parent, standIns } = await orphanOf(1));
    const standIn = standIns[0]!;
    await waitFor(() => isAlive(standIn.pid), `the stand-in ${standIn.pid} to exist`);
    // Its own real start time is not what the row stores: the pid was recycled by this process.
    const actual = processStartOf(standIn.pid);
    expect(actual).toBeDefined();
    const stored = "Thu Jan  1 00:00:00 1970";
    expect(stored).not.toBe(actual);

    const taskId = await s.started();
    await s.controller.record(taskId, { type: "init", sessionId: "session-1" });
    await storePid(s, taskId, standIn, stored);

    parent.kill("SIGKILL");
    await once(parent, "exit");
    expect(isAlive(standIn.pid)).toBe(true);

    const restarted = restart(s);
    const summary = await recoverTasks(restarted.deps);

    // Not ours to signal: the pid is alive, with a start time that says it is someone else's.
    expect(summary).toMatchObject({ killed: 0, resumed: 1 });
    expect(isAlive(standIn.pid)).toBe(true);
    // The stored numbers still no longer name the executor, so they are cleared all the same.
    expect(await pidColumns(s, taskId)).toEqual({
      executor_pid: null,
      executor_pgid: null,
      executor_pid_start: null,
    });
    // And the session of the process that died is resumed rather than briefed again.
    expect(restarted.starts).toHaveLength(1);
    expect(restarted.starts[0]).toMatchObject({ resumeSessionId: "session-1" });
    expect(await s.taskRow(taskId)).toMatchObject({ state: "recovering" });
  } finally {
    for (const standIn of standIns) killGroupQuietly(standIn.pgid);
    if (parent !== undefined && parent.exitCode === null && parent.signalCode === null) {
      parent.kill("SIGKILL");
    }
    await s.close();
  }
});

/** What one phase run committed and what it slept until (the fake runtime of `m2-reach.test.ts`). */
type Run = {
  terminal?: { status: string; result: null };
  sleep?: { until: number; checkpoint: ContactCheckpoint };
};

const fakeRuntime = (run: Run) =>
  ({
    commit: async (change: (tx: unknown, current: unknown) => unknown) => {
      const state = (await change(undefined, undefined)) as {
        status: string;
        outcome: { status: string; result: null };
      };
      if (state.status === "terminal") run.terminal = state.outcome;
    },
    sleepUntil: async (until: number, checkpoint: ContactCheckpoint) => {
      run.sleep = { until, checkpoint };
    },
  }) as unknown as Parameters<ContactTask["definition"]["phases"]["attempt"]>[1];

/** One phase run: the attempt the stored checkpoint names. */
const attempt = async (contact: ContactTask, notificationId: string, attemptAt = 0): Promise<Run> => {
  const run: Run = {};
  const phases = contact.definition.phases;
  await phases.attempt(
    {
      input: { notificationId },
      state: { status: "running", checkpoint: { phase: "attempt", attempt: attemptAt } },
    } as unknown as Parameters<typeof phases.attempt>[0],
    fakeRuntime(run),
    BACKGROUND_CONTEXT,
  );
  return run;
};

test("a result notification pending across a restart is announced once by the new process's contact", async () => {
  const db = await openDb(":memory:");
  try {
    const now = () => NOW;
    // The process that writes the row: one task completes, nobody is there to hear it.
    const before: Notifier = createNotifier({ database: db.database, now, quiet: QUIET });
    const first = await setup({ db, notifier: before });
    const taskId = await first.started();
    const drive = driveTask(first.deps, taskId);
    await until(() => first.streams.length === 1);
    first.stream.push({ type: "init", sessionId: "session-1" });
    await until(async () => (await first.taskRow(taskId))?.state === "running");
    first.stream.push({ type: "result", ok: true, text: "checks pass", costUsd: 0.02 });
    await drive;
    await until(async () => (await first.taskRow(taskId))?.state === "completed");
    const row = first.announced[0]!;
    /** The owner is there: the contact task is free to speak the row. */
    const presence: { reading(): PresenceReading } = {
      reading: () => ({
        pageVisible: true,
        audioRunning: true,
        macIdleSeconds: 1,
        recentSpeech: false,
        present: true,
        speaking: false,
      }),
    };
    expect(await before.get(row.id)).toMatchObject({ status: "pending", attemptCount: 0 });

    // The restart: the notifier, the contact task and the rows are the only things that carry over.
    const after: Notifier = createNotifier({ database: db.database, now, quiet: QUIET });
    const spoken: Notification[] = [];
    const contact = createContactTask({
      notifier: after,
      presence,
      scheduler: {
        requestAnnouncement: async (batch) => {
          spoken.push(...batch);
          return "acknowledged";
        },
      },
      now,
      quiet: QUIET,
    });

    const announced = await attempt(contact, row.id, 0);
    expect(spoken).toHaveLength(1);
    expect(spoken[0]).toMatchObject({ id: row.id, taskId, kind: "completed" });
    expect(announced.terminal).toEqual({ status: "completed", result: null });
    expect(await after.get(row.id)).toMatchObject({ status: "acknowledged" });

    // A phase rerun (the checkpoint of the attempt that was interrupted by another restart) is a
    // no-op on an acknowledged row: the owner does not hear the same completion a second time.
    const again = await attempt(contact, row.id, 0);
    expect(again.terminal).toEqual({ status: "completed", result: null });
    expect(spoken).toHaveLength(1);
    // One row of that kind, so the second process had nothing else to announce.
    expect(
      (await after.list()).filter((entry) => entry.taskId === taskId && entry.kind === "completed"),
    ).toHaveLength(1);
  } finally {
    await db.close();
  }
});
