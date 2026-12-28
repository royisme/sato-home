// The ask path of the pi backend (s-ask-1): the model asks the owner to choose, the owner chooses,
// and the answer is data in the tool result, never an approval. The wire is the fake `pi --mode rpc`
// child (test/fixtures/fake-pi.ts); the extension is the real one pi loads with `-e`.

import { expect, spyOn, test } from "bun:test";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { startPi, type PiSpawn } from "../src/executor/pi";
import approvalExtension from "../src/executor/pi-approval-ext";
import askExtension from "../src/executor/pi-ask-ext";
import type { TaskEvent, TaskHandle } from "../src/executor/types";

const FAKE = join(import.meta.dir, "fixtures", "fake-pi.ts");

type Launch = { command: string; args: string[]; pid: number; writes: unknown[][] };

const launches: Launch[] = [];

/** Runs the fake instead of pi and remembers the argv and the pid. */
const fakeSpawn =
  (scenario: string): PiSpawn =>
  (command, args, options) => {
    const env = { ...(options.env as Record<string, string>), FAKE_PI_SCENARIO: scenario };
    const child = spawn(process.execPath, [FAKE, ...args], { ...options, env });
    if (child.stdin === null) throw new Error("the fake pi child needs stdin");
    launches.push({ command, args, pid: child.pid ?? 0, writes: spyOn(child.stdin, "write").mock.calls });
    return child;
  };

const params = () => ({
  cwd: process.cwd(),
  root: process.cwd(),
  objective: "make the failing test pass",
  constraints: ["no push"],
  acceptance: ["bun test exits 0"],
  env: { PATH: "/usr/local/bin:/usr/bin", HOME: "/tmp/fake-home" } as Record<string, string | undefined>,
});

const deps = (scenario: string) => ({
  spawn: fakeSpawn(scenario),
  model: "fake/model-id",
  command: "pi",
  extensionPath: "/repo/src/executor/pi-approval-ext.ts",
  askExtensionPath: "/repo/src/executor/pi-ask-ext.ts",
  cancelWaitMs: 2000,
  shutdownWaitMs: 50,
  sandbox: "off" as const,
});

/** Events up to and including the first one `stop` accepts; a timeout fails with what did arrive. */
async function collect(
  handle: TaskHandle,
  stop: (events: TaskEvent[]) => boolean,
  ms = 5000,
): Promise<TaskEvent[]> {
  const events: TaskEvent[] = [];
  const iterator = handle.events[Symbol.asyncIterator]();
  const started = Date.now();
  while (!stop(events)) {
    const left = ms - (Date.now() - started);
    if (left <= 0) throw new Error(`timed out with ${JSON.stringify(events)}`);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const guard = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out with ${JSON.stringify(events)}`)), left);
    });
    const next = await Promise.race([iterator.next(), guard]);
    clearTimeout(timer);
    if (next.done === true) break;
    events.push(next.value);
  }
  return events;
}

const isResult = (events: TaskEvent[]) => events.some((event) => event.type === "result");
const progressOf = (events: TaskEvent[]) =>
  events.flatMap((event) => (event.type === "progress" ? [event.text] : []));
const questionOf = (events: TaskEvent[]) =>
  events.filter((event): event is Extract<TaskEvent, { type: "question" }> => event.type === "question");

/** The group is killed in every test, whether it passed or threw. */
const killLaunched = () => {
  for (const { pid } of launches) {
    if (pid === 0) continue;
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  launches.length = 0;
};

const askTool = () => {
  let tool:
    | {
        name: string;
        description: string;
        execute(
          toolCallId: string,
          params: { question: string; options: string[] },
          signal: AbortSignal,
          onUpdate: (update: unknown) => void,
          ctx: { ui: { select(title: string, options: string[]): Promise<string | undefined> } },
        ): Promise<{ content: { type: "text"; text: string }[] }>;
      }
    | undefined;
  askExtension({
    registerTool: (registered) => {
      // The extension also registers host_exec (s-host-1); this file tests the ask tool.
      if ((registered as { name: string }).name === "ask_owner") tool = registered as typeof tool;
    },
  });
  if (tool === undefined) throw new Error("the ask extension registered no tool");
  return tool;
};

test("the ask tool returns the owner's choice as its result", async () => {
  const tool = askTool();
  const result = await tool.execute(
    "call-1",
    { question: "Which one?", options: ["A", "B"] },
    new AbortController().signal,
    () => {},
    { ui: { select: async () => "B" } },
  );
  expect(result.content).toEqual([{ type: "text", text: "The owner chose: B" }]);
});

test("the ask tool distinguishes the owner's own words from a suggestion", async () => {
  const tool = askTool();
  expect(tool.description).toBe("Ask the owner a question, with two to four suggested answers. Use it when the decision is the owner's to make and guessing would be wrong. The owner may pick a suggestion or answer in their own words; the answer comes back as the result.");
  // Pi's rpc-mode.js select parser returns r.value unchanged, including a value outside options.
  const result = await tool.execute("call-1", { question: "Which one?", options: ["A", "B"] },
    new AbortController().signal, () => {}, { ui: { select: async () => "another choice" } });
  expect(result.content).toEqual([{ type: "text", text: "The owner answered in their own words: another choice" }]);
});

test("a cancelled question leaves the model to decide or stop", async () => {
  const tool = askTool();
  const result = await tool.execute(
    "call-1",
    { question: "Which one?", options: ["A", "B"] },
    new AbortController().signal,
    () => {},
    { ui: { select: async () => undefined } },
  );
  expect(result.content).toEqual([
    { type: "text", text: "No answer: decide yourself, or stop and say why" },
  ]);
});

test("our own ask tool is not gated: the owner is asked by the question, not by a card", async () => {
  let handler:
    | ((event: { toolName: string; input: Record<string, unknown> }, ctx: unknown) => Promise<unknown>)
    | undefined;
  approvalExtension({ on: (_event, registered) => { handler = registered as typeof handler; } });
  if (handler === undefined) throw new Error("the approval extension registered no handler");
  const asked: string[] = [];
  const allowed = await handler(
    { toolName: "ask_owner", input: { question: "Which one?", options: ["A", "B"] } },
    { ui: { confirm: async (title: string) => { asked.push(title); return true; } } },
  );
  expect(allowed).toBeUndefined();
  expect(asked).toEqual([]);
});

test("one select gives one question event", async () => {
  try {
    const handle = startPi(params(), deps("ask"));
    const events = await collect(handle, (events) => questionOf(events).length > 0);
    const questions = questionOf(events);
    expect(questions).toEqual([
      { type: "question", requestId: "ask-1", question: "Which one?", options: ["A", "B"] },
    ]);
    // The ask tool reaches the model: the tool list names it (pi `docs/cli.md`).
    expect(launches[0].args).toContain("bash,read,write,edit,ask_owner,report_progress,report_finding,web_search,web_fetch,run_feature");
    expect(launches[0].args).toContain("/repo/src/executor/pi-ask-ext.ts");
  } finally {
    killLaunched();
  }
});

test("choose writes the value the owner picked", async () => {
  try {
    const handle = startPi(params(), deps("ask"));
    const asked = await collect(handle, (events) => questionOf(events).length > 0);
    const request = questionOf(asked)[0];
    expect(request?.type).toBe("question");
    expect(handle.choose?.(request?.requestId ?? "", "B")).toBe(true);
    const rest = await collect(handle, isResult);
    expect(progressOf(rest)).toContain("answered: B");
  } finally {
    killLaunched();
  }
});

test("the write-grant wrapper forwards choose", async () => {
  try {
    // Through the sandbox wrapper, so the forward in executor/pi.ts is the path taken.
    const handle = startPi(params(), { ...deps("ask"), sandbox: "srt" });
    const asked = await collect(handle, (events) => questionOf(events).length > 0);
    const request = questionOf(asked)[0];
    expect(handle.choose?.(request?.requestId ?? "", "A")).toBe(true);
    const rest = await collect(handle, isResult);
    expect(progressOf(rest)).toContain("answered: A");
    await handle.cancel();
  } finally {
    killLaunched();
  }
});

test("free text answers an open question once; an approval id, empty text and a second answer write nothing", async () => {
  try {
    const handle = startPi(params(), deps("ask"));
    await collect(handle, (events) => questionOf(events).length > 0);
    expect(handle.choose?.("appr-1", "allow")).toBe(false);
    expect(handle.choose?.("ask-1", "")).toBe(false);
    expect(handle.choose?.("ask-1", "another choice")).toBe(true);
    expect(handle.choose?.("ask-1", "B")).toBe(false);
    const rest = await collect(handle, isResult);
    expect(progressOf(rest)).toContain("answered: another choice");
    const responses = launches[0]!.writes.map(([chunk]) => JSON.parse(String(chunk)) as { type: string; id?: string; value?: string })
      .filter((record) => record.type === "extension_ui_response");
    expect(responses).toEqual([{ type: "extension_ui_response", id: "ask-1", value: "another choice" }]);
  } finally {
    killLaunched();
  }
});

test("undefined still cancels an open question once", async () => {
  try {
    const handle = startPi(params(), deps("ask"));
    await collect(handle, (events) => questionOf(events).length > 0);
    expect(handle.choose?.("ask-1", undefined)).toBe(true);
    expect(handle.choose?.("ask-1", "B")).toBe(false);
    expect(progressOf(await collect(handle, isResult))).toContain("answered: cancelled");
  } finally {
    killLaunched();
  }
});

test("an input request is cancelled at once", async () => {
  try {
    const handle = startPi(params(), deps("input"));
    const events = await collect(handle, isResult);
    expect(progressOf(events)).toContain("input: cancelled");
  } finally {
    killLaunched();
  }
});
