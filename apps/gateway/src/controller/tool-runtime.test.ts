// Purpose: controller commands journal receipts atomically; brain tools stay per turn and outside the registry on voice as on Telegram; an offered tool keeps its argument repair; invalid arguments are repaired against the schema; a huge result spills to the overflow store but a read never does; answer_task never answers an approval.
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRegistry, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { questionSnapshots } from "../agent/questions";
import { createTaskTools } from "../agent/tools";
import { ARGS, api, context, outputText, setup, type Setup } from "../../test/m2-fixture";
import { createThreads } from "../coordinator/threads";
import { createToolRuntime } from "./tool-runtime";
import { createOverflowStore } from "../agent/overflow-store";
import { BRAIN_TOOLS } from "./tool-list";

test("brain turns offer pi's four tools without installing any in the registry", async () => {
  const tasks = await setup();
  const root = mkdtempSync(join(tmpdir(), "brain-runtime-"));
  const registry = createRegistry();
  try {
    const runtime = createToolRuntime({
      openQuestions: async () => new Map(),
      registry, threads: createThreads(tasks.db.database), rootDeferred: async () => [],
      createTask: () => Promise.reject(new Error("no task in this test")),
      brain: { root, executor: { sandbox: "off", hardStops: [] } },
    });
    for (const conv of ["telegram", "self", "page", "device"] as const) {
      const turn = await runtime.forTurn(conv, 1);
      expect(turn.offered().map((tool) => tool.name)).toEqual([...BRAIN_TOOLS]);
      expect(turn.offered().find((tool) => tool.name === "bash")?.description).toContain("ends within 10 s; longer work is a task");
    }
    expect(registry.snapshot().tools()).toEqual([]);
    const turn = await runtime.forTurn("telegram", 2);
    expect(await turn.run({ type: "toolCall", id: "bash", name: "bash", arguments: { command: "printf ready" } }, 1))
      .toEqual({ isError: false, content: [{ type: "text", text: "ready" }] });
  } finally {
    rmSync(root, { recursive: true, force: true });
    await tasks.db.close();
  }
});

test("voice brain turns add all four tools to the registry tools, as on Telegram (k-mouthswitch-1)", async () => {
  const tasks = await setup();
  const root = mkdtempSync(join(tmpdir(), "voice-runtime-"));
  const registry = createRegistry();
  registry.install(defineExtension({ name: "voice-tools", tools: [defineTool({
    name: "device_look", description: "Looks.", parameters: { type: "object", properties: {} },
    execute: async () => ({ output: [] }),
  })] }));
  try {
    const runtime = createToolRuntime({
      openQuestions: async () => new Map(),
      registry, threads: createThreads(tasks.db.database), rootDeferred: async () => [],
      createTask: () => Promise.reject(new Error("no task in this test")),
      brain: { root, executor: { sandbox: "off", hardStops: [] } },
    });
    for (const conv of ["device", "page", "telegram", "self", "thread:work"] as const) {
      expect((await runtime.forTurn(conv, 1)).offered().map((tool) => tool.name)).toEqual(["device_look", ...BRAIN_TOOLS]);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
    await tasks.db.close();
  }
});

test("a registry tool's prepareArguments stays on its offered entry; a tool without one has none (k-agentloop-1)", async () => {
  const tasks = await setup();
  const registry = createRegistry();
  const repair = (args: unknown) => args;
  const parameters = { type: "object", properties: {} } as const;
  registry.install(defineExtension({
    name: "device-tools",
    tools: [
      defineTool({ name: "device_fix", description: "Fixes.", parameters, prepareArguments: repair, execute: async () => ({ output: [] }) }),
      defineTool({ name: "device_look", description: "Looks.", parameters, execute: async () => ({ output: [] }) }),
    ],
  }));
  try {
    const runtime = createToolRuntime({
      openQuestions: async () => new Map(),
      registry, threads: createThreads(tasks.db.database), rootDeferred: async () => [],
      createTask: () => Promise.reject(new Error("no task in this test")),
    });
    const offered = (await runtime.forTurn("telegram", 1)).offered();
    expect(offered.find((tool) => tool.name === "device_fix")?.prepareArguments).toBe(repair);
    expect(offered.find((tool) => tool.name === "device_look")).toEqual({ name: "device_look", description: "Looks.", parameters });
  } finally {
    await tasks.db.close();
  }
});

test.each(["sleep", "wait"] as const)("a controller tool's %s park becomes an error result", async (kind) => {
  const tasks = await setup();
  try {
    const registry = createRegistry();
    registry.install(defineExtension({ name: "device-tools", tools: [defineTool({
      name: "device_look", description: "Looks.", parameters: { type: "object", properties: {} },
      execute: async () => kind === "sleep" ? { kind, until: Date.now() + 1000 } : { kind, on: [], policy: "allSettled" },
    })] }));
    const runtime = createToolRuntime({
      openQuestions: async () => new Map(),
      registry, threads: createThreads(tasks.db.database), rootDeferred: async () => [],
      createTask: () => Promise.reject(new Error("no task in this test")),
    });
    const turn = await runtime.forTurn("telegram", 1);
    expect(await turn.run({ type: "toolCall", id: "look", name: "device_look", arguments: {} }, 1)).toEqual({
      content: [{ type: "text", text: "Tool device_look asked to park; the controller turn does not park tool calls" }],
      isError: true,
    });
  } finally {
    await tasks.db.close();
  }
});

const runtimeOf = (tasks: Setup) => {
  const threads = createThreads(tasks.db.database);
  const registry = createRegistry();
  registry.install(defineExtension({
    name: "task-tools",
    // As `run.ts` wires `host.startedVia`: a call of the Telegram coordinator conversation is `telegram`.
    tools: createTaskTools(tasks.controller, "session-1", {
      questions: tasks.questions,
      threads,
      startedVia: (id) => (threads.convOf(id) === "telegram" ? "telegram" : "voice"),
    }),
  }));
  return createToolRuntime({
    registry,
    threads,
    rootDeferred: async () => [],
    createTask: () => Promise.reject(new Error("the fixture's launch starts no durable task")),
    openQuestions: () => questionSnapshots(tasks.db.database),
  });
};

test("answer_task refuses an approval and leaves its row and task untouched", async () => {
  const tasks = await setup();
  try {
    const taskId = await tasks.started();
    await tasks.request(taskId);
    const before = await tasks.taskRow(taskId);
    const result = await (await runtimeOf(tasks).forTurn("telegram", 7)).run({
      type: "toolCall", id: "answer", name: "answer_task", arguments: { task_id: taskId, text: "allow" },
    }, 1);
    const fact = `refused: task ${taskId} has no open question.`;
    expect(result).toEqual({ content: [{ type: "text", text: fact }], isError: false, receipt: "refused" });
    expect(await tasks.db.database.get("SELECT status, answered_via, heard_text FROM ha_requests WHERE id = 'req-1'"))
      .toEqual({ status: "pending", answered_via: null, heard_text: null });
    expect(await tasks.taskRow(taskId)).toEqual(before);
    expect(tasks.calls).toEqual([]);
    expect(await commandRows(tasks)).toEqual([
      { conv: "telegram", task: taskId, payload: JSON.stringify({ id: "7:1", verb: "answer", receipt: "refused", fact }) },
    ]);
  } finally {
    await tasks.db.close();
  }
});

const ask = async (tasks: Setup) => {
  const taskId = await tasks.started();
  await tasks.controller.record(taskId, { type: "init", sessionId: "session-1" });
  const handle = { ...tasks.handle, choose: (id: string, value: string | undefined) => {
    tasks.calls.push(`choose ${id} ${value}`);
    return true;
  } };
  tasks.handles.set(taskId, handle);
  await tasks.questions.register(taskId, { type: "question", requestId: "q-1", question: "Which one?", options: ["A", "B"] }, { handle });
  return taskId;
};

const answerCall = (taskId: string) => ({
  type: "toolCall" as const, id: "answer", name: "answer_task", arguments: { task_id: taskId, text: "another choice" },
});

test("answer_task applies the words, journals one answer and supplies the early-end receipt", async () => {
  const tasks = await setup();
  try {
    const taskId = await ask(tasks);
    const result = await (await runtimeOf(tasks).forTurn("telegram", 8)).run(answerCall(taskId), 1);
    const fact = `applied: task ${taskId} has the owner's answer.`;
    expect(result).toEqual({ content: [{ type: "text", text: fact }], isError: false, receipt: "applied" });
    expect(tasks.calls).toEqual(["choose q-1 another choice"]);
    expect(await tasks.db.database.get("SELECT status, answered_via, heard_text FROM ha_requests WHERE id = 'q-1'"))
      .toEqual({ status: "answered", answered_via: "telegram", heard_text: "another choice" });
    expect(await commandRows(tasks)).toEqual([
      { conv: "telegram", task: taskId, payload: JSON.stringify({ id: "8:1", verb: "answer", receipt: "applied", fact }) },
    ]);
  } finally {
    await tasks.db.close();
  }
});

test("answer_task on the old path records voice and writes no command row", async () => {
  const tasks = await setup();
  try {
    const taskId = await ask(tasks);
    const answerTask = createTaskTools(tasks.controller, "session-1", { questions: tasks.questions })[5];
    expect(outputText(await answerTask.execute({ task_id: taskId, text: "another choice" }, api("call-1"), context)))
      .toBe(`applied: task ${taskId} has the owner's answer.`);
    expect(await tasks.db.database.get("SELECT answered_via FROM ha_requests WHERE id = 'q-1'"))
      .toEqual({ answered_via: "voice" });
    expect(await commandRows(tasks)).toEqual([]);
  } finally {
    await tasks.db.close();
  }
});

test("answer_task refuses expired questions and backends without choose, and validates nonempty arguments", async () => {
  const tasks = await setup();
  try {
    const taskId = await ask(tasks);
    const turn = await runtimeOf(tasks).forTurn("telegram", 9);
    expect(turn.offered().find((tool) => tool.name === "answer_task")?.description)
      .toBe("Give the owner's answer to the question a task is waiting on, in the owner's words. The result says applied at once. An approval is not a question: only the owner's tap answers it, and this tool refuses it.");
    for (const arguments_ of [{ task_id: "", text: "x" }, { task_id: taskId, text: "" }])
      expect((await turn.run({ ...answerCall(taskId), arguments: arguments_ }, 1)).isError).toBe(true);
    tasks.handles.set(taskId, tasks.handle);
    expect((await turn.run(answerCall(taskId), 2)).content)
      .toEqual([{ type: "text", text: `refused: task ${taskId} has no running executor that takes an answer in words; the question stays open.` }]);
    tasks.clock.now += 2 * 60 * 60 * 1000;
    expect((await turn.run(answerCall(taskId), 3)).content)
      .toEqual([{ type: "text", text: `refused: task ${taskId}'s question expired.` }]);
    expect(tasks.calls).toEqual([]);
    expect(await tasks.db.database.get("SELECT status FROM ha_requests WHERE id = 'q-1'"))
      .toEqual({ status: "pending" });
  } finally {
    await tasks.db.close();
  }
});

test("a failed answer journal append rolls back the question claim and task state", async () => {
  const tasks = await setup();
  try {
    const taskId = await ask(tasks);
    const before = await tasks.taskRow(taskId);
    await tasks.db.database.exec("DROP TABLE ha_events");
    const result = await (await runtimeOf(tasks).forTurn("telegram", 10)).run(answerCall(taskId), 1);
    expect(result.isError).toBe(true);
    expect(await tasks.db.database.get("SELECT status FROM ha_requests WHERE id = 'q-1'"))
      .toEqual({ status: "pending" });
    expect(await tasks.taskRow(taskId)).toEqual(before);
    expect(tasks.calls).toEqual([]);
  } finally {
    await tasks.db.close();
  }
});
const startCall = (args: Record<string, unknown> = {}) => ({
  type: "toolCall" as const,
  id: "call-a",
  name: "start_task",
  arguments: { objective: "check the backup", constraints: [], acceptance: ["a report"], ...args },
});

const commandRows = (tasks: Setup) =>
  tasks.db.database.all<{ conv: string; task: string | null; payload: string }>(
    "SELECT conv, task, payload FROM ha_events WHERE kind = 'command' ORDER BY seq",
  );

test("start_task in a Telegram turn: started_via and conv telegram, and a rerun of the trigger gives one task, one receipt and one command row", async () => {
  const tasks = await setup();
  try {
    const runtime = runtimeOf(tasks);
    const first = await (await runtime.forTurn("telegram", 12)).run(startCall({ title: "备份" }), 1);
    // The same trigger again (a retry, or a restart's recovery): a new turn, the same call number.
    const again = await (await runtime.forTurn("telegram", 12)).run({ ...startCall({ title: "备份" }), id: "call-b" }, 1);
    const rows = await tasks.db.database.all<{ id: string; started_via: string; conv: string }>("SELECT id, started_via, conv FROM ha_tasks");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ started_via: "telegram", conv: "telegram" });
    const fact = `applied: task ${rows[0]!.id} started ("备份").`;
    expect(first).toEqual({ content: [{ type: "text", text: fact }], isError: false, receipt: "applied" });
    expect(again).toEqual(first);
    expect(await commandRows(tasks)).toEqual([
      { conv: "telegram", task: rows[0]!.id, payload: JSON.stringify({ id: "12:1", verb: "start", receipt: "applied", fact }) },
    ]);
  } finally {
    await tasks.db.close();
  }
});

test("a task started through the old conversation has conv NULL and appends no command row", async () => {
  const tasks = await setup();
  try {
    const [startTask] = createTaskTools(tasks.controller, "session-1");
    outputText(await startTask.execute(ARGS, api("call-1"), context));
    expect(await tasks.db.database.all("SELECT conv FROM ha_tasks")).toEqual([{ conv: null }]);
    expect(await commandRows(tasks)).toEqual([]);
  } finally {
    await tasks.db.close();
  }
});

test("a refused start writes a refused command row and no task row", async () => {
  const tasks = await setup();
  try {
    const result = await (await runtimeOf(tasks).forTurn("telegram", 3)).run(startCall({ cwd: "/" }), 2);
    expect(result.receipt).toBe("refused");
    expect(await tasks.taskCount()).toBe(0);
    const rows = await commandRows(tasks);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.task).toBeNull();
    expect(JSON.parse(rows[0]!.payload)).toMatchObject({ id: "3:2", verb: "start", receipt: "refused" });
  } finally {
    await tasks.db.close();
  }
});

test("an applied start writes its task row and its command row in one transaction: a failed journal append leaves no task", async () => {
  const tasks = await setup();
  try {
    // The append fails inside the start's transaction, so the task row it would commit with goes too.
    await tasks.db.database.exec("DROP TABLE ha_events");
    const result = await (await runtimeOf(tasks).forTurn("telegram", 4)).run(startCall(), 1);
    expect(result.isError).toBe(true);
    expect(await tasks.taskCount()).toBe(0);
    expect(tasks.launched).toHaveLength(0);
  } finally {
    await tasks.db.close();
  }
});

test("a steer_task rerun with the same request key stores one steer row and appends one command row", async () => {
  const tasks = await setup();
  try {
    const runtime = runtimeOf(tasks);
    await (await runtime.forTurn("telegram", 5)).run(startCall(), 1);
    const taskId = (await tasks.db.database.get<{ id: string }>("SELECT id FROM ha_tasks"))?.id ?? "";
    await tasks.controller.record(taskId, { type: "init", sessionId: "session-1" });
    const revision = (await tasks.taskRow(taskId))?.revision ?? -1;
    const steer = {
      type: "toolCall" as const,
      id: "call-s",
      name: "steer_task",
      arguments: { task_id: taskId, instruction: "use epub", mode: "append", expected_revision: revision },
    };
    const first = await (await runtime.forTurn("telegram", 6)).run(steer, 1);
    const again = await (await runtime.forTurn("telegram", 6)).run({ ...steer, id: "call-t" }, 1);
    expect(first.receipt).toBe("accepted");
    expect(again).toEqual(first);
    expect(await tasks.db.database.all("SELECT kind FROM ha_task_events WHERE task = ? AND kind = 'steer'", taskId)).toHaveLength(1);
    expect((await commandRows(tasks)).map((row) => JSON.parse(row.payload) as { verb: string; id: string })).toMatchObject([
      { verb: "start", id: "5:1" },
      { verb: "steer", id: "6:1" },
    ]);
  } finally {
    await tasks.db.close();
  }
});

/** A call result's text parts, joined. */
const textOf = (content: { type: string; text?: string }[]): string => content.map((part) => part.text ?? "").join("\n");

test("invalid arguments are repaired against the schema and validated again; valid ones are never touched (k-toolrepair-1)", async () => {
  const tasks = await setup();
  const registry = createRegistry();
  const seen: unknown[] = [];
  const stages: [string, Record<string, unknown> | undefined][] = [];
  registry.install(defineExtension({ name: "device-tools", tools: [defineTool({
    name: "device_fix", description: "Fixes.",
    parameters: { type: "object", properties: { file_path: { type: "string" }, limit: { type: "number" } }, required: ["file_path"] },
    execute: async (args) => { seen.push(args); return { output: [] }; },
  })] }));
  try {
    const runtime = createToolRuntime({
      openQuestions: async () => new Map(),
      registry, threads: createThreads(tasks.db.database), rootDeferred: async () => [],
      createTask: () => Promise.reject(new Error("no task in this test")),
      onStage: (stage, fields) => { stages.push([stage, fields]); },
    });
    const turn = await runtime.forTurn("telegram", 1);
    const call = (args: Record<string, string>) => ({ type: "toolCall" as const, id: "fix", name: "device_fix", arguments: args });
    expect((await turn.run(call({ filePath: "a.txt", limit: "5" }), 1)).isError).toBe(false);
    expect(seen[0]).toEqual({ file_path: "a.txt", limit: 5 });
    expect(stages).toEqual([["tool_args_repaired", { tool: "device_fix", repairs: "renamed:filePath->file_path,coerced:limit:number" }]]);
    // A valid call passes as validated, with no repair line.
    expect((await turn.run(call({ file_path: "b.txt", path: "kept" }), 2)).isError).toBe(false);
    expect(seen[1]).toEqual({ file_path: "b.txt", path: "kept" });
    expect(stages).toHaveLength(1);
    // Nothing to repair: the first validation error comes back.
    const failed = await turn.run(call({ name: "c.txt" }), 3);
    expect(failed.isError).toBe(true);
    expect(textOf(failed.content)).toContain('Validation failed for tool "device_fix"');
    expect(seen).toHaveLength(2);
  } finally {
    await tasks.db.close();
  }
});

test("a result over the limit is saved whole to the overflow store with a head and a footer; read is never spilled (k-toolrepair-1)", async () => {
  const tasks = await setup();
  const root = mkdtempSync(join(tmpdir(), "overflow-runtime-"));
  const registry = createRegistry();
  const stages: [string, Record<string, unknown> | undefined][] = [];
  const big = Array.from({ length: 2_000 }, (_, index) => `line ${index} ${"x".repeat(20)}`).join("\n");
  registry.install(defineExtension({ name: "device-tools", tools: [defineTool({
    name: "device_dump", description: "Dumps.", parameters: { type: "object", properties: {} },
    execute: async () => ({ output: [{ type: "text", text: big }] }),
  })] }));
  try {
    const runtime = createToolRuntime({
      openQuestions: async () => new Map(),
      registry, threads: createThreads(tasks.db.database), rootDeferred: async () => [],
      createTask: () => Promise.reject(new Error("no task in this test")),
      brain: { root, executor: { sandbox: "off", hardStops: [] } },
      overflow: createOverflowStore({ root }),
      onStage: (stage, fields) => { stages.push([stage, fields]); },
    });
    const turn = await runtime.forTurn("telegram", 1);
    const dumped = await turn.run({ type: "toolCall", id: "dump", name: "device_dump", arguments: {} }, 1);
    expect(dumped.content).toHaveLength(1);
    const text = textOf(dumped.content);
    const path = /Full output saved to (\S+) /.exec(text)?.[1] ?? "";
    expect(readFileSync(path, "utf8")).toBe(big);
    expect(text.startsWith("line 0 ")).toBe(true);
    expect(text.length).toBeLessThan(12_500);
    expect(text).toMatch(/\[Output truncated: showing lines 1-\d+ of 2000 \(\d+ of \d+ chars\)\. Full output saved to .+ — use read with offset\/limit to inspect\.\]$/);
    expect(stages).toEqual([["tool_output_overflow", { tool: "device_dump", chars: big.length, path: path.slice(root.length + 1) }]]);
    // Reading a large file back stays whole, and writes no second file.
    const file = join(root, "big.txt");
    writeFileSync(file, big.slice(0, 40_000));
    const read = await turn.run({ type: "toolCall", id: "read", name: "read", arguments: { path: file } }, 2);
    expect(textOf(read.content)).not.toContain("[Output truncated: showing lines");
    expect(textOf(read.content).length).toBeGreaterThan(32_000);
    expect(stages).toHaveLength(1);
    expect(existsSync(path)).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
    await tasks.db.close();
  }
});
