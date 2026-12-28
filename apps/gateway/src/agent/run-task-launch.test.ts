// Purpose: a launch runs the task in place in its directory of the agent home, calls no git, and a failed launch fails the task.
import { expect, test } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { mkdtempSync, existsSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createExecTask, createLaunch } from "./exec-task";
import { driveTask } from "./run-task";
import { SqliteTaskController } from "./tasks";
import { until, setup, ROOT } from "./run-task-fixture";

test("a launch that throws fails the task instead of leaving it starting", async () => {
  const s = await setup();
  const execTask = createExecTask(s.deps);
  const api = {
    createTask: async () => {
      throw new Error("the durable task must not be created");
    },
  } as unknown as Pick<ToolExecutionApi, "createTask">;
  // The durable task cannot be created: that step of the launch is what throws (issue i29).
  const controller = new SqliteTaskController({
    database: s.db.database,
    root: ROOT,
    now: () => s.clock.now,
    handles: s.handles,
    launch: createLaunch(
      { database: s.db.database, controller: s.controller, execTask, context: BACKGROUND_CONTEXT },
      api,
    ),
  });
  const result = await controller.start({
    requestKey: "session-1:call-1",
    objective: "fix the failing check",
    constraints: [],
    acceptance: [],
  });
  // The refusal says why instead of the error escaping (i29); the row is failed, not `starting`.
  if (!("refused" in result)) throw new Error("a failed launch must refuse the start");
  expect(result.refused.startsWith("launch failed: ")).toBe(true);
  const row = await s.db.database.get<{ id: string; state: string }>("SELECT id, state FROM ha_tasks");
  expect(row?.state).toBe("failed");
  // The failure is an event too, so the status view has the reason.
  expect((await s.events(row?.id ?? "")).map((event) => event.kind)).toEqual(["created", "result"]);
});

/**
 * A `git` on PATH that records it was called and fails: a launch must never reach one.
 * Returns the marker file and a restore function.
 */
const gitSpy = () => {
  const bin = mkdtempSync(join(tmpdir(), "ha-no-git-"));
  const marker = join(bin, "called");
  writeFileSync(join(bin, "git"), `#!/bin/sh\necho "$@" >> "${marker}"\nexit 1\n`, { mode: 0o755 });
  const original = process.env.PATH;
  process.env.PATH = `${bin}${original === undefined ? "" : `:${original}`}`;
  return {
    called: () => existsSync(marker),
    restore: () => {
      if (original === undefined) delete process.env.PATH;
      else process.env.PATH = original;
      rmSync(bin, { recursive: true, force: true });
    },
  };
};

test("a task runs the executor in its own directory, calls no git and ends unchecked", async () => {
  const s = await setup();
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "ha-in-place-")));
  writeFileSync(join(workspace, "notes.txt"), "owner's own\n");
  const git = gitSpy();
  try {
    const created: { input: unknown; options: unknown }[] = [];
    const api = {
      createTask: async (_task: unknown, input: unknown, options: unknown) => {
        created.push({ input, options });
        return 1;
      },
    } as unknown as Pick<ToolExecutionApi, "createTask">;
    const launch = createLaunch(
      { database: s.db.database, controller: s.controller, execTask: createExecTask(s.deps), context: BACKGROUND_CONTEXT },
      api,
    );
    const controller = new SqliteTaskController({
      database: s.db.database,
      root: workspace,
      now: () => s.clock.now,
      handles: s.handles,
      launch,
      // No check runs at finish (s-done-2), so this runner is never reached and the head is not read.
      run: async () => {
        throw new Error("no check should run at finish");
      },
    });

    const result = await controller.start({
      requestKey: "session-1:call-1",
      objective: "change the notes",
      constraints: [],
      acceptance: [],
    });
    if ("refused" in result) throw new Error(result.refused);

    // Nothing was branched: the row points at the task's own directory, the agent home here.
    const row = await s.db.database.get<{ worktree_path: string; base_commit: string | null }>(
      "SELECT worktree_path, base_commit FROM ha_tasks WHERE id = ?",
      result.taskId,
    );
    expect(row?.worktree_path).toBe(workspace);
    expect(row?.base_commit).toBeNull();
    expect(git.called()).toBe(false);
    expect(created).toHaveLength(1);

    const drive = driveTask({ ...s.deps, controller, root: workspace }, result.taskId);
    await until(() => s.started.length === 1);
    // The executor ran in that directory itself.
    expect(s.started[0]).toMatchObject({ cwd: workspace, root: workspace });
    s.stream.push({ type: "init", sessionId: "session-1" });
    s.stream.push({ type: "result", ok: true, text: "notes changed", costUsd: 0 });
    await drive;

    const done = await s.db.database.get<{ state: string; acceptance_state: string }>(
      "SELECT state, acceptance_state FROM ha_tasks WHERE id = ?",
      result.taskId,
    );
    expect(done).toMatchObject({ state: "completed", acceptance_state: "unchecked" });
    expect(git.called()).toBe(false);
    // The owner's own file is where they left it, and the sentence is the result alone (s-done-2).
    expect(existsSync(join(workspace, "notes.txt"))).toBe(true);
    const notification = await s.db.database.get<{ payload: string }>(
      "SELECT payload FROM ha_notifications WHERE task = ?",
      result.taskId,
    );
    const spoken = (JSON.parse(notification?.payload ?? "{}") as { text?: string }).text ?? "";
    expect(spoken).toBe("notes changed.");
  } finally {
    git.restore();
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("cancelling a task leaves its directory alone", async () => {
  const s = await setup();
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "ha-in-place-cancel-")));
  writeFileSync(join(workspace, "notes.txt"), "keep me\n");
  const git = gitSpy();
  try {
    const launch = createLaunch(
      { database: s.db.database, controller: s.controller, execTask: createExecTask(s.deps), context: BACKGROUND_CONTEXT },
      { createTask: async () => 1 } as unknown as Pick<ToolExecutionApi, "createTask">,
    );
    const controller = new SqliteTaskController({
      database: s.db.database,
      root: workspace,
      now: () => s.clock.now,
      handles: s.handles,
      launch,
    });
    const result = await controller.start({
      requestKey: "session-1:call-1",
      objective: "change the notes",
      constraints: [],
      acceptance: [],
    });
    if ("refused" in result) throw new Error(result.refused);

    const drive = driveTask({ ...s.deps, controller, root: workspace }, result.taskId);
    await until(() => s.started.length === 1);
    s.stream.push({ type: "init", sessionId: "session-1" });
    await until(async () => (await s.taskRow(result.taskId)).state === "running");
    expect(await controller.cancel(result.taskId, "the owner stopped it")).toBe("cancel_requested");
    s.stream.push({ type: "result", ok: false, text: "interrupted", costUsd: 0 });
    await drive;

    expect(await s.taskRow(result.taskId)).toMatchObject({ state: "cancelled" });
    // A stop is never a cleanup: the directory a task ran in is left as it was.
    expect(existsSync(join(workspace, "notes.txt"))).toBe(true);
    expect(git.called()).toBe(false);
  } finally {
    git.restore();
    rmSync(workspace, { recursive: true, force: true });
  }
});
