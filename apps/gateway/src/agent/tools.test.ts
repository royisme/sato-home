// Purpose: task tools expose the host's guarded operations without calling a model.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, ToolExecutionApi, ToolExecutionResult, ToolPark } from "@earendil-works/pi-durable";
import { outputText } from "./conversation-fixture";
import { compile } from "@earendil-works/pi-schema";
import { workDirOf } from "./layout";
import { MockTaskController } from "./mock-tasks";
import type { TaskController } from "./tools";
import type { TaskView } from "./task-view";
import { createTaskTools, type StartParams } from "./tools";

const context = BACKGROUND_CONTEXT;
// Only callId is read by the tools; the rest of the API belongs to the Harness.
const api = (callId: string) => ({ callId }) as unknown as ToolExecutionApi;
/** A call that runs in conversation `conversationId` (k-fork-1: the kind of a turn is read from it). */
const apiIn = (callId: string, conversationId: ConversationId) => ({ callId, conversationId }) as unknown as ToolExecutionApi;
/** The id of a wake turn's fork. */
const WAKE_FORK = 12 as ConversationId;

const tools = (sessionId = "session-1") => createTaskTools(new MockTaskController(), sessionId);

/**
 * One tool by name, with its parameters erased: the list's element type is a union of tools, so a
 * lookup through it would intersect every tool's arguments. These tests call one tool at a time.
 */
type AnyTool = {
  name: string;
  execute(
    args: Record<string, unknown>,
    api: ToolExecutionApi,
    toolContext: typeof BACKGROUND_CONTEXT,
  ): Promise<ToolExecutionResult | ToolPark>;
};
const toolNamed = (list: readonly unknown[], name: string) =>
  (list as readonly AnyTool[]).find((tool) => tool.name === name)!;

// Purpose: history_search is not among the tools; memory_search is the single recall tool.
test("history_search is not among the tools", () => {
  expect(tools().map((tool) => tool.name)).not.toContain("history_search");
  expect(tools().map((tool) => tool.name)).toEqual([
    "start_task",
    "get_task_status",
    "steer_task",
    "cancel_task",
    "open_artifact",
    "answer_task",
    "reset",
    "choose_task",
    "confirm_task",
    "memory_append",
    "memory_edit",
    "memory_search",
    "memory_read",
    "library_facts",
    "add_reminder",
    "list_reminders",
    "cancel_reminder",
    "add_routine",
    "list_routines",
    "cancel_routine",
    "set_routine_title",
    "web_search",
    "web_fetch",
    "home_read",
    "home_write",
    "set_wait_lines",
    "set_task_model",
    "set_voice_provider",
    "ask_role",
    // k-provtools-1: the brain's five provider tools.
    "provider_list", "provider_save", "provider_remove", "provider_test", "provider_key",
    "propose_action",
  ]);
});

test("reset reaches the host's reset, and says so when the host has none", async () => {
  const resets: string[] = [];
  const withHost = createTaskTools(new MockTaskController(), "session-1", {
    reset: () => {
      resets.push("reset");
      return Promise.resolve();
    },
  });
  const reset = toolNamed(withHost, "reset");
  expect(outputText(await reset.execute({}, api("call-1"), context))).toBe(
    "Starting a fresh conversation.",
  );
  expect(resets).toEqual(["reset"]);

  // Without a host (a test, or the mock path) the tool still answers, with no call behind it.
  const bare = toolNamed(tools(), "reset");
  expect(outputText(await bare.execute({}, api("call-2"), context))).toBe(
    "A fresh conversation is not available here.",
  );
});

test("start_task reports the task, and one call id cannot start twice", async () => {
  const controller = new MockTaskController();
  const [startTask] = createTaskTools(controller, "session-1");
  const args = {
    objective: "fix the failing check",
    constraints: ["no new dependencies"],
    acceptance: ["bun test passes"],
  };

  const first = outputText(await startTask.execute(args, api("call-7"), context));
  expect(first).toBe("applied: task t-1 started.");

  const repeat = outputText(await startTask.execute(args, api("call-7"), context));
  expect(repeat).toBe("applied: task t-1 started.");
  expect(controller.view()?.taskId).toBe("t-1");

  const second = outputText(await startTask.execute(args, api("call-8"), context));
  expect(second).toBe("refused: task t-1 is running");
});

test("status, steer, cancel and artifact tools report the controller's answer", async () => {
  const controller = new MockTaskController();
  const [startTask, getTaskStatus, steerTask, cancelTask, openArtifact] =
    createTaskTools(controller, "session-1");

  await startTask.execute(
    { objective: "fix it", constraints: [], acceptance: [] },
    api("call-1"),
    context,
  );

  const status = outputText(await getTaskStatus.execute({ task_id: "t-1" }, api("call-2"), context));
  expect(status).toContain("task t-1: running, revision 1.");
  // The mock's card data (s-prog-7): the objective's first line is the title, the clock the elapsed.
  expect(status).toContain("Title: fix it");
  expect(status).toContain("Elapsed: 0 min");
  expect(
    outputText(await steerTask.execute(
      { task_id: "t-1", instruction: "use the helper", mode: "append", expected_revision: 1 },
      api("call-3"),
      context,
    )),
  ).toBe("accepted: task t-1 has the instruction; the executor reads it at its next step.");
  expect(
    outputText(await steerTask.execute(
      { task_id: "t-1", instruction: "too late", mode: "append", expected_revision: 1 },
      api("call-4"),
      context,
    )),
  ).toBe("refused: task t-1 ended or its revision changed; nothing was sent.");

  const { requestId } = controller.requestApproval("t-1", "Write src/main.ts?");
  // The status view names the request, its revision and the digest the owner answers (i33).
  const pending = outputText(await getTaskStatus.execute({ task_id: "t-1" }, api("call-5"), context));
  expect(pending).toContain(`Pending approval: request_id=${requestId}, digest=mock.`);
  expect(pending).toContain("revision 3");

  controller.registerArtifact("t-1", "preview", "http://127.0.0.1:3000/");
  expect(
    outputText(await openArtifact.execute(
      { task_id: "t-1", artifact_id: "preview" },
      api("call-8"),
      context,
    )),
  ).toBe("artifact preview: http://127.0.0.1:3000/");

  expect(
    outputText(await cancelTask.execute(
      { task_id: "t-1", reason: "enough" },
      api("call-9"),
      context,
    )),
  ).toBe("accepted: task t-1 was asked to stop; its end is reported when the executor confirms.");
  expect(
    outputText(await cancelTask.execute(
      { task_id: "t-404", reason: "nothing" },
      api("call-10"),
      context,
    )),
  ).toBe("refused: unknown task t-404");
});

// s-prog-7: the progress question's data is the card's data. The controller computes every field
// (title, minutes, stage, class) in code; this pins what the tool hands the model, verbatim, so
// the model can only phrase it in the owner's language — a raw tool name never appears.
test("get_task_status returns the card's data: title, state, minutes, stage with its count, tool class and minutes, last output and silence (s-prog-7)", async () => {
  const view: TaskView = {
    taskId: "t-9",
    projectId: "demo",
    state: "running",
    phase: "running",
    revision: 7,
    latestEvidence: "",
    latestEvidenceAt: 0,
    createdAt: 0,
    progress: {
      title: "下载《罪案追凶》",
      elapsedMin: 23,
      stage: "下载章节 (12/40)",
      tool: { toolClass: "run", min: 4 },
      line: "chapter 12 saved",
      silentMin: 6,
    },
  };
  const mock = new MockTaskController();
  const controller: TaskController = {
    start: mock.start.bind(mock),
    view: async () => view,
    steer: mock.steer.bind(mock),
    cancel: mock.cancel.bind(mock),
    answer: mock.answer.bind(mock),
    artifact: mock.artifact.bind(mock),
  };
  const [, getTaskStatus] = createTaskTools(controller, "session-1");
  expect(outputText(await getTaskStatus.execute({}, api("call-1"), context))).toBe(
    [
      "task t-9: running, revision 7.",
      "Title: 下载《罪案追凶》",
      "Elapsed: 23 min",
      "Stage: 下载章节 (12/40)",
      "Tool: run, 4 min",
      "Last output: chapter 12 saved",
      "No new output: 6 min",
    ].join("\n"),
  );
});

test("start_task's model: an allowlisted one passes to the controller, one off the list is refused with the list", async () => {
  const { modelRig } = await import("../../test/model-fixture");
  const rig = modelRig();
  const seen: (string | undefined)[] = [];
  const controller = new MockTaskController();
  const start = controller.start.bind(controller);
  controller.start = async (params: StartParams) => {
    seen.push(params.model);
    return start(params);
  };
  const [startTask] = createTaskTools(controller, "session-1", { models: rig.choice });
  const base = { objective: "design the api", constraints: [], acceptance: [] };

  const refused = outputText(await startTask.execute({ ...base, model: "gpt-9" }, api("call-1"), context));
  expect(refused).toContain("refused: model_not_allowed");
  expect(refused).toContain("magpie/auto/gpt-6.1-sol");
  expect(seen).toEqual([]);

  const started = outputText(await startTask.execute({ ...base, model: "magpie/auto/gpt-6.1-sol" }, api("call-2"), context));
  expect(started).toBe("applied: task t-1 started.");
  expect(seen).toEqual(["magpie/auto/gpt-6.1-sol"]);
});

// r-home-1: the task runs in the agent's home or in a directory the model names inside it.
test("start_task forwards the optional cwd", async () => {
  const seen: StartParams[] = [];
  const controller = new MockTaskController();
  controller.start = async (params) => {
    seen.push(params);
    return { refused: "test refusal" };
  };
  const [startTask] = createTaskTools(controller, "session-1");
  const base = { objective: "write a note", constraints: [], acceptance: [] };
  await startTask.execute({ ...base, cwd: "notes" }, api("with"), context);
  expect(seen.at(-1)?.cwd).toBe("notes");
  await startTask.execute(base, api("without"), context);
  expect(seen.at(-1)).not.toHaveProperty("cwd");
});

// Purpose: with no `cwd`, start_task runs in the work directory the host names for the calling
// conversation, and an explicit `cwd` still wins (k-rundir-2).
test("start_task's default cwd is the caller's work directory: the thread's own, or workspace/", async () => {
  const run = mkdtempSync(join(tmpdir(), "homeagent-tools-"));
  try {
    const seen: StartParams[] = [];
    const controller = new MockTaskController();
    controller.start = async (params) => {
      seen.push(params);
      return { refused: "test refusal" };
    };
    // The ids two conversations' calls carry, and the host's answer for each (wiring/delivery.ts's shape).
    const TELEGRAM_CONV = 5 as ConversationId;
    const THREAD_CONV = 6 as ConversationId;
    const nameOf = (id: ConversationId) => (id === THREAD_CONV ? "法语" : undefined);
    const [startTask] = createTaskTools(controller, "session-1", {
      workDir: (id) => workDirOf(run, nameOf(id)),
    });
    const base = { objective: "write a note", constraints: [], acceptance: [] };

    await startTask.execute(base, apiIn("thread", THREAD_CONV), context);
    expect(seen.at(-1)?.cwd).toBe(join(run, "workspace", "法语"));
    await startTask.execute(base, apiIn("telegram", TELEGRAM_CONV), context);
    expect(seen.at(-1)?.cwd).toBe(join(run, "workspace"));
    // An explicit cwd wins, and it is left for taskDirectory to check against the run directory.
    await startTask.execute({ ...base, cwd: "notes" }, apiIn("explicit", TELEGRAM_CONV), context);
    expect(seen.at(-1)?.cwd).toBe("notes");
    // A host with no workDir passes no cwd, as on the old durable path.
    const [bare] = createTaskTools(controller, "session-1");
    await bare.execute(base, apiIn("bare", TELEGRAM_CONV), context);
    expect(seen.at(-1)).not.toHaveProperty("cwd");
  } finally {
    rmSync(run, { recursive: true, force: true });
  }
});

// s-prog-5: the title is the owner's own language. No real model runs here: the description is the
// model's instruction (pinned in conversation-prompts.test.ts), and these pin what the host does
// with what the model wrote: the schema holds it to 30 characters and the controller gets it unchanged.
test("start_task's title: a Chinese and an English title reach the controller unchanged; the schema caps it at 30 characters and makes it optional", async () => {
  const seen: StartParams[] = [];
  const controller = new MockTaskController();
  controller.start = async (params) => {
    seen.push(params);
    return { refused: "test refusal" };
  };
  const [startTask] = createTaskTools(controller, "session-1");
  const base = { constraints: [], acceptance: [] };
  const chinese = {
    ...base,
    objective: "Download the novel 罪案追凶 starting from chapter 1024 onwards",
    title: "下载《罪案追凶》1024章起",
  };
  const english = { ...base, objective: "Fix the failing login test", title: "Fix the login test" };
  for (const call of [chinese, english]) {
    await startTask.execute(call, api(call.title), context);
    expect(seen.at(-1)?.title).toBe(call.title);
    expect(seen.at(-1)?.objective).toBe(call.objective);
  }
  await startTask.execute({ ...base, objective: "no title" }, api("no-title"), context);
  expect(seen.at(-1)).not.toHaveProperty("title");

  const { check } = compile(startTask.parameters);
  expect(check(chinese)).toBe(true);
  expect(check(english)).toBe(true);
  expect(check({ ...base, objective: "no title" })).toBe(true);
  // Characters are counted as code points: 30 Chinese characters fit, 31 do not, and nothing is empty.
  expect(check({ ...base, objective: "x", title: "字".repeat(30) })).toBe(true);
  expect(check({ ...base, objective: "x", title: "字".repeat(31) })).toBe(false);
  expect(check({ ...base, objective: "x", title: "" })).toBe(false);
});

// Purpose: start_task in a routine turn carries the turn's kind as the task's started_via.
test("start_task in a routine turn carries the turn's kind as its started_via", async () => {
  const { modelRig } = await import("../../test/model-fixture");
  const seen: StartParams[] = [];
  const controller = new MockTaskController();
  const start = controller.start.bind(controller);
  controller.start = async (params) => {
    seen.push(params);
    return start(params);
  };
  const base = { objective: "fix checks", constraints: [], acceptance: [] };

  // A subscription model: the task starts and carries the turn's kind as its started_via.
  const [started] = createTaskTools(controller, "session-1", {
    models: modelRig().choice,
    startedVia: () => "routine",
  });
  expect(outputText(await started.execute(base, api("r3"), context))).toBe("applied: task t-1 started.");
  expect(seen.at(-1)).toMatchObject({ startedVia: "routine" });
});

// Purpose: start_task in a wake turn carries the wake kind; the kind comes from the call's conversation id (k-fork-1).
test("start_task in a wake turn carries the wake kind as its started_via", async () => {
  const { modelRig } = await import("../../test/model-fixture");
  const seen: StartParams[] = [];
  const controller = new MockTaskController();
  const start = controller.start.bind(controller);
  controller.start = async (params) => {
    seen.push(params);
    return start(params);
  };
  const base = { objective: "fix checks", constraints: [], acceptance: [] };

  // A subscription model: the task starts and carries the wake kind as its started_via; the
  // call runs on the wake's fork, and its conversation id names the kind.
  const [started] = createTaskTools(controller, "session-1", {
    models: modelRig().choice,
    startedVia: (conversationId) => (conversationId === WAKE_FORK ? "wake" : "voice"),
  });
  expect(outputText(await started.execute(base, apiIn("w2", WAKE_FORK), context))).toBe("applied: task t-1 started.");
  expect(seen.at(-1)).toMatchObject({ startedVia: "wake" });
});

// Purpose: a task started in a dream turn is unattended.
test("a task started in a dream turn is unattended", async () => {
  const { modelRig } = await import("../../test/model-fixture");
  const { UNATTENDED } = await import("../types");
  const seen: StartParams[] = [];
  const controller = new MockTaskController();
  const start = controller.start.bind(controller);
  controller.start = async (params) => { seen.push(params); return start(params); };
  const args = { objective: "fix checks", constraints: [], acceptance: [] };
  const [allowed] = createTaskTools(controller, "dream", { models: modelRig().choice, startedVia: () => "dream" });
  expect(outputText(await allowed.execute(args, api("d2"), context))).toBe("applied: task t-1 started.");
  expect(seen.at(-1)).toMatchObject({ startedVia: "dream" });
  expect(UNATTENDED).toContain("dream");
});
