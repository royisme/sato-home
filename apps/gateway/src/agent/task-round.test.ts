// Purpose: how one executor session's events end a task: a result waits for a usage limit or finishes, the host runs no check (r-check-1), and verdicts and failed texts are recorded; a host_call is answered with the gateway's own web actions (k-ctltools-1); tool_result keeps optional isError and durationMs in ha_task_events (d-pierr-1).
import { expect, test } from "bun:test";
import { join } from "node:path";
import { config } from "../config";
import type { CommandRunner } from "./checks";
import type { TaskHandle } from "../executor/types";
import { running, setup, taskDirOf } from "./run-task-fixture";
import { createTaskRound, decideAfterResult, type AfterResultInput, type AfterResultDecision } from "./task-round";

const result = { type: "result" as const, ok: true, text: "done", costUsd: 0 };

/** A usage limit: the text names the reset, the code computes the instant. */
const limit = { ...result, ok: false, text: "Claude usage limit reached. Your usage limit resets 1:20am." };
const wait_until = {
  now: Date.parse("2026-11-05T19:00:00Z"),
  timeZone: "America/Toronto",
};

const rows: { name: string; input: AfterResultInput; expected: AfterResultDecision }[] = [
  { name: "ordinary ok result finishes", input: { result }, expected: { kind: "finish" } },
  { name: "ordinary failed result finishes", input: { result: { ...result, ok: false } }, expected: { kind: "finish" } },
  { name: "a usage limit that names its reset time waits for it", input: { result: limit, wait_until }, expected: { kind: "wait_until", resetAt: Date.parse("2026-11-06T06:20:00Z") } },
  { name: "an error that names no time never waits", input: { result: { ...result, ok: false, text: "the build broke" }, wait_until }, expected: { kind: "finish" } },
  { name: "an ok result never waits", input: { result, wait_until }, expected: { kind: "finish" } },
];
for (const row of rows) test(row.name, () => expect(decideAfterResult(row.input)).toEqual(row.expected));

test("an ok result ends the task with one record and one finish and no check run (r-check-1)", async () => {
  const commands: string[][] = [];
  const run: CommandRunner = async (argv) => {
    commands.push(argv);
    return { exitCode: 0, output: "" };
  };
  const s = await setup(run);
  const { taskId, drive } = await running(s);
  s.stream.push({ type: "result", ok: true, text: "done", costUsd: 0 });
  await drive;

  expect((await s.events(taskId)).filter((event) => event.kind === "result")).toHaveLength(1);
  expect(await s.db.database.all("SELECT kind FROM ha_notifications WHERE task = ?", taskId)).toEqual([{ kind: "completed" }]);
  expect(await s.db.database.get("SELECT state, acceptance_state, check_exit_code FROM ha_tasks WHERE id = ?", taskId))
    .toEqual({ state: "completed", acceptance_state: "unchecked", check_exit_code: null });
  expect(commands).toEqual([]);
});

/** The stage lines of one name, as the fixture recorded them. */
const staged = (s: Awaited<ReturnType<typeof setup>>, name: string) =>
  s.stages.filter((stage) => stage.stage === name);

test("every verdict event becomes one ha_verdicts row and nothing else changes (s-aud-1)", async () => {
  const s = await setup();
  const { taskId, drive } = await running(s);
  const worktree = taskDirOf(taskId);
  s.stream.push({ type: "verdict", layer: "rule", tool: "Read", input: { file_path: `${worktree}/src/a.ts` }, verdict: "allow", reason: "Read: inside the worktree" });
  s.stream.push({ type: "verdict", layer: "rule", tool: "Bash", input: { command: "bun test a.test.ts" }, verdict: "ask", reason: "Bash: not the check argv" });
  s.stream.push({ type: "verdict", layer: "rule", tool: "Bash", input: { command: "ls" }, verdict: "allow", reason: "Bash: read-only commands in the task's scope" });
  s.stream.push({ type: "verdict", layer: "reviewer", class: "write", model: "magpie/codex/gpt-6.1-terra", ms: 1234, tool: "Write", input: { file_path: "/tmp/task-1/out.txt" }, verdict: "allow", reason: "scratch file" });
  s.stream.push({ type: "result", ok: true, text: "done", costUsd: 0 });
  await drive;

  // The acceptance query of the slice: allow and ask rows, one per decision the gate made.
  const grouped = await s.db.database.all<{ layer: string; verdict: string; n: number }>(
    "SELECT layer, verdict, COUNT(*) AS n FROM ha_verdicts WHERE task = ? GROUP BY layer, verdict ORDER BY layer, verdict",
    taskId,
  );
  expect(grouped).toEqual([
    { layer: "reviewer", verdict: "allow", n: 1 },
    { layer: "rule", verdict: "allow", n: 2 },
    { layer: "rule", verdict: "ask", n: 1 },
  ]);
  // One row per verdict, sequenced, with the input redacted the way a request row's is.
  const rows = await s.db.database.all<{ seq: number; tool: string; input_redacted: string; created_at: number }>(
    "SELECT seq, tool, input_redacted, created_at FROM ha_verdicts WHERE task = ? ORDER BY seq",
    taskId,
  );
  expect(rows).toHaveLength(4);
  expect(rows.map((row) => row.seq)).toEqual([1, 2, 3, 4]);
  expect(rows[0]).toMatchObject({ tool: "Read", input_redacted: `{"file_path":"${worktree}/src/a.ts"}` });
  expect(rows.every((row) => row.created_at === s.clock.now)).toBe(true);
  // The reviewer's columns (s-rev-1): a rule row carries none of them, a reviewer row all three.
  expect(await s.db.database.get("SELECT class, model, ms FROM ha_verdicts WHERE task = ? AND seq = 1", taskId)).toEqual({ class: null, model: null, ms: null });
  expect(await s.db.database.get("SELECT class, model, ms FROM ha_verdicts WHERE task = ? AND seq = 4", taskId))
    .toEqual({ class: "write", model: "magpie/codex/gpt-6.1-terra", ms: 1234 });
  // The event log keeps nothing of the verdicts: they have their own table.
  expect((await s.events(taskId)).filter((event) => event.kind === "verdict")).toEqual([]);
  // k-frictionfacts-1: the one ask is one guard row with the command head and the rule, never the command.
  expect(await s.db.database.all("SELECT source, decision, rule, head, task FROM ha_guard_events")).toEqual([
    { source: "executor", decision: "ask", rule: "Bash: not the check argv", head: "bun test", task: taskId },
  ]);
});

test("a failed result writes one task_failed_text stage line, even when the task then waits", async () => {
  const s = await setup();
  s.deps.executorModel = () => "magpie/group/deepseek-flash";
  const { taskId, drive } = await running(s);
  // The limit text parks the task (s-quota-1); the line is written before that decision.
  s.stream.push({ type: "result", ok: false, text: "Claude usage limit reached. Your usage limit resets 1:20am.", costUsd: 0 });
  await drive;

  expect(staged(s, "task_failed_text")).toEqual([
    {
      stage: "task_failed_text",
      fields: {
        task: taskId,
        model: "magpie/group/deepseek-flash",
        text: "Claude usage limit reached. Your usage limit resets 1:20am.",
      },
    },
  ]);
});

test("an ok result writes no task_failed_text line", async () => {
  const s = await setup();
  const { drive } = await running(s);
  s.stream.push({ type: "result", ok: true, text: "done", costUsd: 0 });
  await drive;

  expect(staged(s, "task_failed_text")).toEqual([]);
});

test("a host_call calls the gateway's web action once and replies once with its text (k-ctltools-1)", async () => {
  const s = await setup();
  try {
    const started = await s.controller.start({
      requestKey: "session-1:call-1", objective: "search the web", constraints: [], acceptance: [],
    });
    if ("refused" in started) throw new Error(started.refused);
    const searched: string[] = [];
    const fetched: string[] = [];
    const replies: string[] = [];
    const handle: TaskHandle = {
      events: (async function* () {})(), sessionId: undefined,
      steer: async () => {}, cancel: async () => {},
      answer: () => {},
      reply: (requestId, text) => { replies.push(`${requestId}: ${text}`); },
    };
    const round = createTaskRound(
      {
        ...s.deps,
        host: {
          webSearch: async (query) => { searched.push(query); return "the grounded answer"; },
          webFetch: async (url) => { fetched.push(url); return "the page text"; },
        },
      },
      { taskId: started.taskId, handle, model: undefined, progress: () => {}, lookAtCap: async () => false },
    );
    expect(await round({ type: "host_call", requestId: "w-1", tool: "web_search", input: { query: "costco sales this week" } }))
      .toEqual({ kind: "continue" });
    expect(await round({ type: "host_call", requestId: "w-2", tool: "web_fetch", input: { url: "https://example.com/flyer" } }))
      .toEqual({ kind: "continue" });
    // Each action ran once with its own argument, and each request was answered once with its text.
    expect(searched).toEqual(["costco sales this week"]);
    expect(fetched).toEqual(["https://example.com/flyer"]);
    expect(replies).toEqual(["w-1: the grounded answer", "w-2: the page text"]);
    // The calls are part of the task's record, like any other tool event.
    expect((await s.events(started.taskId)).filter((event) => event.kind === "host_call")).toHaveLength(2);
  } finally {
    await s.db.close();
  }
});

test("a run_feature host_call reaches host.runFeature with its name and args and returns its text (k-secret-2)", async () => {
  const s = await setup();
  try {
    const started = await s.controller.start({
      requestKey: "session-1:call-feature", objective: "run a feature", constraints: [], acceptance: [],
    });
    if ("refused" in started) throw new Error(started.refused);
    const ran: { name: string; args: string[] }[] = [];
    const replies: string[] = [];
    const handle: TaskHandle = {
      events: (async function* () {})(), sessionId: undefined,
      steer: async () => {}, cancel: async () => {}, answer: () => {},
      reply: (requestId, text) => { replies.push(`${requestId}: ${text}`); },
    };
    const round = createTaskRound(
      {
        ...s.deps,
        host: {
          runFeature: async (name, args) => { ran.push({ name, args }); return "exit 0\n[secret]"; },
        },
      },
      { taskId: started.taskId, handle, model: undefined, progress: () => {}, lookAtCap: async () => false },
    );
    expect(await round({ type: "host_call", requestId: "f-1", tool: "run_feature", input: { name: "wake", args: ["--fast"] } }))
      .toEqual({ kind: "continue" });
    expect(ran).toEqual([{ name: "wake", args: ["--fast"] }]);
    expect(replies).toEqual(["f-1: exit 0\n[secret]"]);

    const missingRound = createTaskRound(
      { ...s.deps, host: {} },
      { taskId: started.taskId, handle, model: undefined, progress: () => {}, lookAtCap: async () => false },
    );
    await missingRound({ type: "host_call", requestId: "f-2", tool: "run_feature", input: { name: "wake", args: [] } });
    expect(replies[1]).toBe("f-2: Feature runs are not available here.");
  } finally {
    await s.db.close();
  }
});

test("a finding of a task with a conv enqueues one finding notification; with conv NULL it keeps the journal row alone (k-finding-1)", async () => {
  const s = await setup();
  try {
    const handle: TaskHandle = {
      events: (async function* () {})(), sessionId: undefined,
      steer: async () => {}, cancel: async () => {}, answer: () => {},
    };
    const roundOf = (taskId: string) =>
      createTaskRound(s.deps, { taskId, handle, model: undefined, progress: () => {}, lookAtCap: async () => false });
    const withConv = await s.controller.start({
      requestKey: "session-1:finding-conv", objective: "look something up", constraints: [], acceptance: [],
    });
    const without = await s.controller.start({
      requestKey: "session-1:finding-old", objective: "look something up", constraints: [], acceptance: [],
    });
    if ("refused" in withConv || "refused" in without) throw new Error("task refused");
    await s.db.database.run("UPDATE ha_tasks SET conv = 'telegram' WHERE id = ?", withConv.taskId);

    expect(await roundOf(withConv.taskId)({ type: "finding", text: "The first answer was wrong." })).toEqual({ kind: "continue" });
    expect(await roundOf(without.taskId)({ type: "finding", text: "The first answer was wrong." })).toEqual({ kind: "continue" });

    expect(await s.db.database.all("SELECT task, kind, payload FROM ha_notifications WHERE kind = 'finding'"))
      .toEqual([{ task: withConv.taskId, kind: "finding", payload: expect.stringContaining("The first answer was wrong.") }]);
    for (const taskId of [withConv.taskId, without.taskId]) {
      expect(await s.db.database.all("SELECT kind FROM ha_events WHERE task = ? AND kind = 'task_progress'", taskId)).toHaveLength(1);
    }
  } finally {
    await s.db.close();
  }
});

test("tool_result preserves optional isError and durationMs in ha_task_events (d-pierr-1)", async () => {
  const s = await setup();
  try {
    const started = await s.controller.start({
      requestKey: "session-1:tool-result-meta", objective: "run a tool", constraints: [], acceptance: [],
    });
    if ("refused" in started) throw new Error(started.refused);
    const handle: TaskHandle = {
      events: (async function* () {})(), sessionId: undefined,
      steer: async () => {}, cancel: async () => {}, answer: () => {},
    };
    const round = createTaskRound(s.deps, {
      taskId: started.taskId, handle, model: undefined, progress: () => {}, lookAtCap: async () => false,
    });
    await round({ type: "tool_result", toolUseId: "c-1", text: "boom", isError: true, durationMs: 125 });
    await round({ type: "tool_result", toolUseId: "c-2", text: "ok", isError: false, durationMs: 0 });
    await round({ type: "tool_result", toolUseId: "c-3", text: "legacy" });

    const stored = await s.db.database.all<{ payload: string }>(
      "SELECT payload FROM ha_task_events WHERE task = ? AND kind = 'tool_result' ORDER BY seq",
      started.taskId,
    );
    expect(stored.map((row) => JSON.parse(row.payload) as Record<string, unknown>)).toEqual([
      { type: "tool_result", toolUseId: "c-1", text: "boom", isError: true, durationMs: 125 },
      { type: "tool_result", toolUseId: "c-2", text: "ok", isError: false, durationMs: 0 },
      { type: "tool_result", toolUseId: "c-3", text: "legacy" },
    ]);
  } finally {
    await s.db.close();
  }
});

// Purpose: k-libuse-1, an executor read of a library file and a run_feature call become library use rows by task:<id>; bash is never read.
test("a library read and a run_feature call become ha_library_use rows by the task, a bash call none (k-libuse-1)", async () => {
  const s = await setup();
  try {
    const started = await s.controller.start({
      requestKey: "session-1:call-libuse", objective: "use the library", constraints: [], acceptance: [],
    });
    if ("refused" in started) throw new Error(started.refused);
    const handle: TaskHandle = {
      events: (async function* () {})(), sessionId: undefined,
      steer: async () => {}, cancel: async () => {}, answer: () => {}, reply: () => {},
    };
    const round = createTaskRound(
      { ...s.deps, host: { runFeature: async () => "ran" } },
      { taskId: started.taskId, handle, model: undefined, progress: () => {}, lookAtCap: async () => false },
    );
    const skill = join(config.workspace.root, "skill-lib", "skills", "canary", "SKILL.md");
    await round({ type: "tool_use", id: "t1", tool: "read", input: { path: skill } });
    await round({ type: "tool_use", id: "t2", tool: "bash", input: { command: `cat ${skill}` } });
    await round({ type: "host_call", requestId: "f-1", tool: "run_feature", input: { name: "weather", args: [] } });
    expect(await s.db.database.all("SELECT path, op, by FROM ha_library_use ORDER BY id")).toEqual([
      { path: "skill-lib/skills/canary/SKILL.md", op: "read", by: `task:${started.taskId}` },
      { path: "features/weather", op: "run", by: `task:${started.taskId}` },
    ]);
  } finally {
    await s.db.close();
  }
});
