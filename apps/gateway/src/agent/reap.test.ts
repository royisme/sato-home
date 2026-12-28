// The watchdog round's reap (s-reap-1): a terminal task's live executor group is killed once, with
// one `reaped` line; a live task's group and an already-gone group are never touched.
import { expect, test } from "bun:test";
import { reapTerminalExecutors } from "./recover";
import { PID, START_OF_PID, setup } from "./recover-fixture";

/** The round, wired the way `run.ts` wires it; returns the `reaped` lines it said. */
const round = async (s: Awaited<ReturnType<typeof setup>>) => {
  const lines: { stage: string; fields: Record<string, unknown> }[] = [];
  await reapTerminalExecutors({
    database: s.db.database,
    onStage: (stage, fields) => lines.push({ stage, fields: fields ?? {} }),
    killGroup: s.deps.killGroup,
    isAlive: s.deps.isAlive,
    processStart: s.deps.processStart,
    ownPgid: () => 999_999,
  });
  return lines;
};

test("a terminal task whose executor group is still alive is killed once, with one reaped line", async () => {
  const s = await setup();
  const taskId = await s.insertTask({
    state: "completed",
    executor_pid: PID,
    executor_pgid: PID,
    executor_pid_start: START_OF_PID,
  });
  s.alive.add(PID);
  s.startTimes.set(PID, START_OF_PID);

  const lines = await round(s);
  // The next round finds no stored pgid, so the group is never signalled twice.
  const again = await round(s);

  expect(s.killed).toEqual([PID]);
  expect(lines).toEqual([{ stage: "reaped", fields: { task: taskId, pgid: PID } }]);
  expect(again).toEqual([]);
  expect(await s.row(taskId)).toMatchObject({ state: "completed", executor_pgid: null });
});

test("a running task's group is never touched", async () => {
  const s = await setup();
  const taskId = await s.insertTask({
    state: "running",
    executor_pid: PID,
    executor_pgid: PID,
    executor_pid_start: START_OF_PID,
  });
  s.alive.add(PID);
  s.startTimes.set(PID, START_OF_PID);

  const lines = await round(s);

  expect(s.killed).toEqual([]);
  expect(lines).toEqual([]);
  expect(await s.row(taskId)).toMatchObject({ state: "running", executor_pid: PID, executor_pgid: PID });
});

test("a terminal task whose group is already gone is a no-op", async () => {
  const s = await setup();
  await s.insertTask({
    state: "cancelled",
    executor_pid: PID,
    executor_pgid: PID,
    executor_pid_start: START_OF_PID,
  });
  // `ps` still names a start time, but `kill -0` finds no process: the group is gone.
  s.startTimes.set(PID, START_OF_PID);

  const lines = await round(s);

  expect(s.killed).toEqual([]);
  expect(lines).toEqual([]);
});

test("pid 1 and the gateway's own group are never signalled", async () => {
  const s = await setup();
  await s.insertTask({
    state: "failed",
    executor_pid: 1,
    executor_pgid: 1,
    executor_pid_start: START_OF_PID,
  });
  const own = await s.insertTask({
    state: "failed",
    executor_pid: 999_999,
    executor_pgid: 999_999,
    executor_pid_start: START_OF_PID,
  });
  s.alive.add(1);
  s.alive.add(999_999);
  s.startTimes.set(1, START_OF_PID);
  s.startTimes.set(999_999, START_OF_PID);

  const lines = await round(s);

  expect(s.killed).toEqual([]);
  expect(lines).toEqual([]);
  // A skipped row keeps its stored numbers: the reap never acted on it.
  expect(await s.row(own)).toMatchObject({ executor_pgid: 999_999 });
});
