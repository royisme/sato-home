// Purpose: answer_task in a controller turn reaches only the question that was open when the turn began (evo-p1-fix), never one raised while the model ran.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineExtension } from "@earendil-works/pi-durable";
import { setup, type Setup } from "../../test/m2-fixture";
import { until } from "../agent/recover-fixture";
import { questionSnapshots } from "../agent/questions";
import { createTaskTools } from "../agent/tools";
import { createAskedQuestions, MAX_CACHED_ROWS } from "../coordinator/asked-questions";
import { createIntake } from "../coordinator/intake";
import { createThreads } from "../coordinator/threads";
import { createToolRuntime } from "./tool-runtime";
import { createController } from "./turn";

const runtimeOf = (tasks: Setup) => {
  const threads = createThreads(tasks.db.database);
  const registry = createRegistry();
  registry.install(defineExtension({ name: "task-tools", tools: createTaskTools(tasks.controller, "session-1", { questions: tasks.questions, threads }) }));
  return createToolRuntime({
    registry,
    threads,
    rootDeferred: async () => [],
    createTask: () => Promise.reject(new Error("no task in this test")),
    openQuestions: () => questionSnapshots(tasks.db.database),
  });
};
const turnOf = (tasks: Setup) => runtimeOf(tasks).forTurn("telegram", 8);

const start = async () => {
  const tasks = await setup();
  const taskId = await tasks.started();
  await tasks.controller.record(taskId, { type: "init", sessionId: "session-1" });
  const handle = { ...tasks.handle, choose: (id: string, value: string | undefined) => {
    tasks.calls.push(`choose ${id} ${value}`);
    return true;
  } };
  tasks.handles.set(taskId, handle);
  const ask = (requestId: string) =>
    tasks.questions.register(taskId, { type: "question", requestId, question: requestId, options: ["Yes", "No"] }, { handle });
  const answer = (turn: Awaited<ReturnType<typeof turnOf>>) =>
    turn.run({ type: "toolCall", id: "answer", name: "answer_task", arguments: { task_id: taskId, text: "Yes" } }, 1);
  const status = (requestId: string) => tasks.db.database.get("SELECT status FROM ha_requests WHERE id = ?", requestId);
  const refused = {
    content: [{ type: "text" as const, text: `refused: the question task ${taskId} is waiting on was not open when this turn began; nothing was sent.` }],
    isError: false,
    receipt: "refused" as const,
  };
  return { tasks, taskId, ask, answer, status, refused };
};

test("words for an answered question never reach the next question of the task", async () => {
  const { tasks, ask, answer, status, refused } = await start();
  try {
    await ask("q-1");
    const turn = await turnOf(tasks);
    const [card] = await tasks.questions.pending();
    await tasks.questions.answer("q-1", "No", card!.revision, card!.digest, "telegram");
    await ask("q-2");
    expect(await answer(turn)).toEqual(refused);
    expect(await status("q-2")).toEqual({ status: "pending" });
    expect(tasks.calls).toEqual(["choose q-1 No"]);
  } finally {
    await tasks.db.close();
  }
});

test("a question raised after the turn began is not answered by that turn", async () => {
  const { tasks, ask, answer, status, refused } = await start();
  try {
    const turn = await turnOf(tasks);
    await ask("q-1");
    expect(await answer(turn)).toEqual(refused);
    expect(await status("q-1")).toEqual({ status: "pending" });
    expect(tasks.calls).toEqual([]);
  } finally {
    await tasks.db.close();
  }
});

/** The real intake, controller turn, tool runtime and Questions; a scripted model. */
const conversation = async (conv: "telegram" | "device", options: { mouth?: true } = {}) => {
  const base = await start();
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  const home = mkdtempSync(join(tmpdir(), "evo-p1-fix-"));
  const results: string[] = [];
  const said: number[] = [];
  let seq = 0;
  const journal = {
    add: async (row: { kind: string }) => {
      seq += 1;
      if (row.kind === "owner_said") said.push(seq);
      return seq;
    },
  };
  const openQuestions = () => questionSnapshots(base.tasks.db.database);
  const runtime = runtimeOf(base.tasks);
  const controller = createController({
    context: { label: (name: string) => name,
      journal: { history: async () => [], others: async () => [], since: async () => [] },
      system: () => "SYSTEM", threads: () => [], tasksLine: async () => undefined, deferredLine: async () => undefined,
      timeZone: "UTC", now: () => 0,
    },
    tools: {
      forTurn: async (...args: Parameters<typeof runtime.forTurn>) => {
        const turn = await runtime.forTurn(...args);
        return { ...turn, run: async (call, number) => {
          const result = await turn.run(call, number);
          results.push(result.content.map((part) => (part.type === "text" ? part.text : "")).join(""));
          return result;
        } };
      },
    },
    journal, models, promptDir: home, now: () => 0, onStage: () => {},
    controller: () => ({ provider: model.provider, model: model.id, thinking: "off" }),
  });
  let woken!: () => void;
  const wake = new Promise<void>((resolve) => { woken = resolve; });
  const thinks: (() => Promise<void>)[] = [];
  const intake = createIntake({
    journal, talk: controller.talk, openQuestions, oneMind: () => options.mouth !== true,
    think: async (at, row) => { thinks.push(() => intake.wake(at, [`think-${row}`])); },
  });
  intake.wakeThrough({
    onOwnerIdle: async () => {},
    runWake: async (_conv, _rows, talk) => {
      for await (const _delta of talk(99, "think", () => {})) { /* spoken elsewhere */ }
      woken();
    },
  });
  const say = async (text: string) => {
    for await (const _delta of intake.owner(conv, text)) { /* the reply */ }
  };
  const callAnswer = () => fauxAssistantMessage(fauxToolCall("answer_task", { task_id: base.taskId, text: "Yes" }), { stopReason: "toolUse" });
  /** The owner answers q-1 on the phone and the executor asks q-2. */
  const moveOn = async () => {
    const [card] = await base.tasks.questions.pending();
    await base.tasks.questions.answer("q-1", "No", card!.revision, card!.digest, "telegram");
    await base.ask("q-2");
  };
  const check = async () => {
    expect(results).toEqual([base.refused.content[0]!.text]);
    expect(await base.status("q-2")).toEqual({ status: "pending" });
    expect(base.tasks.calls).toEqual(["choose q-1 No"]);
  };
  const close = async () => {
    rmSync(home, { recursive: true, force: true });
    await base.tasks.db.close();
  };
  return { ...base, faux, intake, say, said, thinks, wake, callAnswer, moveOn, check, close };
};

test.each(["telegram", "device"] as const)("%s: a retried turn answers only the question its message met", async (conv) => {
  const t = await conversation(conv);
  try {
    await t.ask("q-1");
    t.faux.setResponses([
      async () => {
        await t.moveOn();
        return fauxAssistantMessage("", { stopReason: "error", errorMessage: "model down" });
      },
      t.callAnswer(),
      fauxAssistantMessage("done"),
    ]);
    await t.say("Yes");
    expect(t.said).toHaveLength(1);
    await t.check();
  } finally {
    await t.close();
  }
});

test.each(["telegram", "device"] as const)("%s: a queued message answers only the question it met", async (conv) => {
  const t = await conversation(conv);
  try {
    await t.ask("q-1");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let busy = false;
    t.faux.setResponses([
      async () => {
        busy = true;
        await gate;
        return fauxAssistantMessage("first");
      },
      t.callAnswer(),
      fauxAssistantMessage("done"),
    ]);
    // On voice the second message cuts the first turn; the gate still keeps it open until the question moved.
    const first = t.say("first");
    await until(() => busy);
    const second = t.say("Yes");
    await until(() => t.said.length === 2);
    await t.moveOn();
    release();
    await Promise.all([first, second]);
    await t.check();
  } finally {
    await t.close();
  }
});

test("a think wake on voice answers only the question the owner's words met", async () => {
  const t = await conversation("device", { mouth: true });
  try {
    await t.ask("q-1");
    t.faux.setResponses([fauxAssistantMessage("[BRAIN] one moment"), t.callAnswer(), fauxAssistantMessage("done")]);
    await t.say("Yes");
    await t.moveOn();
    await t.thinks[0]!();
    await t.wake;
    await t.check();
  } finally {
    await t.close();
  }
});

test("a wake with no owner words answers no question raised after it arrived", async () => {
  const t = await conversation("telegram");
  try {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let busy = false;
    t.faux.setResponses([async () => {
      busy = true;
      await gate;
      return fauxAssistantMessage("first");
    }, t.callAnswer(), fauxAssistantMessage("done")]);
    const first = t.say("first");
    await until(() => busy);
    await t.intake.wake("telegram", ["n-1"]);
    await t.ask("q-1");
    release();
    await first;
    await t.wake;
    expect(await t.status("q-1")).toEqual({ status: "pending" });
    expect(t.tasks.calls).toEqual([]);
  } finally {
    await t.close();
  }
});

test("settled wake bindings are released and orphan bindings stay bounded (evo-p1-fix)", async () => {
  const snapshots = new Map<string, { requestId: string; revision: number; digest: string }>([
    ["task-1", { requestId: "q-1", revision: 1, digest: "d-1" }],
  ]);
  const asked = createAskedQuestions(async () => new Map(snapshots));

  // Settled rows forget their snapshot so subsequent reads return empty.
  asked.arrived(["n-1"]);
  expect((await asked.wake(["n-1"]))?.get("task-1")?.requestId).toBe("q-1");
  asked.forget(["n-1"]);
  expect((await asked.wake(["n-1"]))?.size).toBe(0);

  // Orphan rows that never run a wake evict oldest entries past MAX_CACHED_ROWS.
  const total = MAX_CACHED_ROWS + 5;
  for (let i = 0; i < total; i += 1) asked.arrived([`orphan-${i}`]);
  expect((await asked.wake(["orphan-0"]))?.size).toBe(0);
  expect((await asked.wake([`orphan-${total - 1}`]))?.get("task-1")?.requestId).toBe("q-1");
});
