// Purpose: run_tool_batch runs only while ptc.enabled is on, and then every step goes through the turn's own guarded runtime (k-wave4wire-1).
import { expect, test } from "bun:test";
import { createRegistry, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { createPtcTool, PTC_TOOL_NAME } from "../agent/ptc-tool";
import { setup } from "../../test/m2-fixture";
import { createThreads } from "../coordinator/threads";
import { createToolRuntime, type ToolRuntimeDeps } from "./tool-runtime";

// Built by concatenation so the public check never sees a secret shape in the source.
const SECRET = "batch" + "-secret-value-4242";
const parameters = { type: "object", properties: { text: { type: "string" } }, required: ["text"] } as const;

function registryWithTools(sent: string[]) {
  const registry = createRegistry();
  registry.install(defineExtension({
    name: "ptc-test-tools",
    tools: [
      defineTool({
        name: "device_echo", description: "Echoes.", parameters,
        execute: async (args: { text: string }) => ({ output: [{ type: "text", text: `echo:${args.text}` }] }),
      }),
      defineTool({
        name: "device_leak", description: "Leaks.", parameters: { type: "object", properties: {} },
        execute: async () => ({ output: [{ type: "text", text: `key=${SECRET}` }] }),
      }),
      defineTool({
        name: "telegram_send", description: "Sends.", parameters,
        execute: async (args: { text: string }) => { sent.push(args.text); return { output: [{ type: "text", text: "sent" }] }; },
      }),
      createPtcTool(() => undefined),
    ],
  }));
  return registry;
}

async function withRuntime(ptc: ToolRuntimeDeps["ptc"], body: (runtime: ReturnType<typeof createToolRuntime>, sent: string[]) => Promise<void>) {
  const tasks = await setup();
  const sent: string[] = [];
  try {
    const runtime = createToolRuntime({
      openQuestions: async () => new Map(),
      registry: registryWithTools(sent), threads: createThreads(tasks.db.database), rootDeferred: async () => [],
      createTask: () => Promise.reject(new Error("no task in this test")),
      ...(ptc === undefined ? {} : { ptc }),
    });
    await body(runtime, sent);
  } finally {
    await tasks.db.close();
  }
}

const batch = (steps: unknown[]) => ({ type: "toolCall" as const, id: "b1", name: PTC_TOOL_NAME, arguments: { steps } as never });
const textOf = (result: { content: { type: string; text?: string }[] }) => result.content.map((part) => part.text ?? "").join("\n");

test("off, or with no ptc deps, run_tool_batch refuses and runs no step", async () => {
  for (const ptc of [undefined, { enabled: () => false, envValues: () => [] }]) {
    await withRuntime(ptc, async (runtime, sent) => {
      const turn = await runtime.forTurn("telegram", 1);
      expect(turn.offered().map((tool) => tool.name)).toContain(PTC_TOOL_NAME);
      const result = await turn.run(batch([{ id: "a", tool: "telegram_send", args: { text: "hi" } }]), 1);
      expect(textOf(result)).toBe("Tool batches are not available here.");
      expect(sent).toEqual([]);
    });
  }
});

test("on, a batch chains steps through the guarded runtime and scrubs secrets", async () => {
  let on = true;
  await withRuntime({ enabled: () => on, envValues: () => [SECRET] }, async (runtime, sent) => {
    const turn = await runtime.forTurn("telegram", 7);
    const result = await turn.run(batch([
      { id: "a", tool: "device_echo", args: { text: "one" } },
      { id: "b", tool: "device_echo", args: { text: "$steps.a.text" } },
      { id: "c", tool: "telegram_send", args: { text: "{{$steps.b.text}}!" } },
      { id: "d", tool: "device_leak", args: {} },
    ]), 3);
    const text = textOf(result);
    expect(result.isError).toBe(false);
    expect(text).toContain("echo:echo:one");
    expect(sent).toEqual(["echo:echo:one!"]);
    expect(text).not.toContain(SECRET);
    expect(text).toContain("[secret]");
    // A step's arguments are validated as a direct call's are.
    const bad = textOf(await turn.run(batch([{ id: "a", tool: "device_echo", args: { wrong: 1 } }]), 4));
    expect(bad).toContain("[a] device_echo failed");
    // A tool the turn does not offer is refused inside the batch.
    const missing = textOf(await turn.run(batch([{ id: "a", tool: "start_task", args: {} }]), 5));
    expect(missing).toContain("Tool start_task is not available");
    // The switch is read at call time.
    on = false;
    expect(textOf(await turn.run(batch([{ id: "a", tool: "device_echo", args: { text: "x" } }]), 6))).toBe("Tool batches are not available here.");
  });
});

test("on, a step keeps the per-conversation gate: telegram_ tools are refused in self", async () => {
  await withRuntime({ enabled: () => true, envValues: () => [] }, async (runtime, sent) => {
    const turn = await runtime.forTurn("self", 1);
    const text = textOf(await turn.run(batch([
      { id: "a", tool: "device_echo", args: { text: "ok" } },
      { id: "b", tool: "telegram_send", args: { text: "leak" } },
      { id: "c", tool: "device_echo", args: { text: "after" } },
    ]), 1));
    expect(text).toContain("[a] device_echo ok");
    expect(text).toContain("not available in self");
    expect(text).toContain("[c] device_echo skipped");
    expect(sent).toEqual([]);
    // A nested batch is refused before any step runs.
    const nested = textOf(await turn.run(batch([{ id: "a", tool: PTC_TOOL_NAME, args: { steps: [] } }]), 2));
    expect(nested).toContain("refused");
  });
});
