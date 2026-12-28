// Purpose: the declarative tool batch (k-ptc-1) chains step outputs through $steps references, refuses unsafe plans
// (step cap, duplicate id, self-recursion, prototype keys and paths, forward references), stops fast unless a step says
// continueOnError, stops on abort and timeout, scrubs secrets, caps outputs and never bypasses the guarded invoker.
// No test calls a model or the network.
import { expect, test } from "bun:test";
import {
  PTC_MAX_STEPS, PTC_STEP_OUTPUT_CAP, PTC_TOTAL_OUTPUT_CAP, resolvePtcArgs, runPtcBatch, validatePtcPlan,
  type PtcInvoke, type PtcPlan, type PtcPrior,
} from "./ptc";

/** A fixture secret, built by concatenation so no tracked file holds a key-shaped token (T10). */
const SECRET = ["fixture", "value", "zulu", "9999"].join("-");

const plan = (raw: unknown): PtcPlan => {
  const checked = validatePtcPlan(raw);
  if (!checked.ok) throw new Error(checked.error);
  return checked.plan;
};

/** An invoker that records each call and answers from `answers` by tool name. */
function recorder(answers: Record<string, (args: Record<string, unknown>) => { ok: boolean; text: string }>) {
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  const invoke: PtcInvoke = async (tool, args) => {
    calls.push({ tool, args });
    const answer = answers[tool];
    if (answer === undefined) return { ok: false, text: `unknown tool ${tool}` };
    return answer(args);
  };
  return { calls, invoke };
}

test("steps run in order and chain text and json references, exact and inline", async () => {
  const { calls, invoke } = recorder({
    list: () => ({ ok: true, text: JSON.stringify({ items: [{ name: "alpha" }, { name: "beta" }], count: 2 }) }),
    read: (args) => ({ ok: true, text: `read ${String(args.file)}` }),
    echo: (args) => ({ ok: true, text: JSON.stringify(args) }),
  });
  const result = await runPtcBatch(plan({
    steps: [
      { id: "a", tool: "list", args: {} },
      { id: "b", tool: "read", args: { file: "$steps.a.json.items.1.name" } },
      { id: "c", tool: "echo", args: { whole: "$steps.b.text", n: "$steps.a.json.count", msg: ["got {{$steps.b.text}} of {{$steps.a.json.count}}"] } },
    ],
  }), { invoke, envValues: [] });
  expect(result.ok).toBe(true);
  expect(result.completed).toBe(3);
  expect(calls.map((c) => c.tool)).toEqual(["list", "read", "echo"]);
  expect(calls[1]!.args).toEqual({ file: "beta" });
  expect(calls[2]!.args).toEqual({ whole: "read beta", n: 2, msg: ["got read beta of 2"] });
  expect(result.summaryText).toContain("3 of 3 steps ok, 0 failed");
});

test("validation refuses unsafe or malformed plans", () => {
  const step = (id: string, extra: Record<string, unknown> = {}) => ({ id, tool: "t", args: {}, ...extra });
  const tooMany = Array.from({ length: PTC_MAX_STEPS + 1 }, (_, i) => step(`s${i}`));
  expect(validatePtcPlan({ steps: tooMany.slice(0, PTC_MAX_STEPS) }).ok).toBe(true);
  const refusals: unknown[] = [
    { steps: [] },
    { steps: tooMany },
    { steps: [step("a"), step("a")] },
    { steps: [{ id: "a", tool: "run_tool_batch", args: {} }] },
    { steps: [{ id: "a", tool: " ", args: {} }] },
    { steps: [{ id: "1a", tool: "t", args: {} }] },
    { steps: [{ id: "a", tool: "t", args: [] }] },
    { steps: [{ id: "a", tool: "t", args: JSON.parse('{"__proto__": {"x": 1}}') }] },
    { steps: [{ id: "a", tool: "t", args: { nested: { constructor: 1 } } }] },
    { steps: [step("a"), step("b", { args: { x: "$steps.a.json.__proto__.polluted" } })] },
    { steps: [step("a", { args: { x: "$steps.b.text" } }), step("b")] },
    { steps: [step("a", { args: { x: "$steps.a.text" } })] },
    { steps: [step("a", { args: { x: "hello {{$steps.ghost.text}}" } })] },
    { steps: [step("a", { continueOnError: "yes" })] },
  ];
  for (const raw of refusals) expect(validatePtcPlan(raw).ok).toBe(false);
});

test("resolution fails clearly for a failed step, a missing path and text that is not JSON", () => {
  const prior: PtcPrior = new Map([
    ["ok", { status: "ok", text: "plain words" }],
    ["bad", { status: "failed", text: "boom" }],
    ["js", { status: "ok", text: '{"a":{"b":1}}' }],
  ]);
  expect(resolvePtcArgs({ x: "$steps.bad.text" }, prior)).toEqual({ ok: false, error: "step bad failed" });
  expect(resolvePtcArgs({ x: "$steps.ok.json.a" }, prior)).toEqual({ ok: false, error: "the output of step ok is not valid JSON" });
  expect(resolvePtcArgs({ x: "$steps.js.json.a.c" }, prior)).toEqual({ ok: false, error: "the output of step js has no a.c" });
  expect(resolvePtcArgs({ x: "$steps.js.json.a.constructor" }, prior).ok).toBe(false);
  expect(resolvePtcArgs({ x: "$steps.js.json" }, prior)).toEqual({ ok: true, args: { x: { a: { b: 1 } } } });
  expect(({} as Record<string, unknown>).polluted).toBeUndefined();
});

test("a failed step stops the batch unless it says continueOnError", async () => {
  const answers = { good: () => ({ ok: true, text: "fine" }), bad: () => ({ ok: false, text: "refused by the gate" }) };
  const first = recorder(answers);
  const stopped = await runPtcBatch(plan({ steps: [
    { id: "a", tool: "bad", args: {} }, { id: "b", tool: "good", args: {} },
  ] }), { invoke: first.invoke, envValues: [] });
  expect(stopped.ok).toBe(false);
  expect(first.calls.map((c) => c.tool)).toEqual(["bad"]);
  expect(stopped.steps.map((s) => s.status)).toEqual(["failed", "skipped"]);
  expect(stopped.summaryText).toContain("refused by the gate");
  expect(stopped.summaryText).toContain("stopped: step a failed");

  const second = recorder(answers);
  const went = await runPtcBatch(plan({ steps: [
    { id: "a", tool: "bad", args: {}, continueOnError: true }, { id: "b", tool: "good", args: {} },
    { id: "c", tool: "good", args: { x: "$steps.a.text" } },
  ] }), { invoke: second.invoke, envValues: [] });
  expect(second.calls.map((c) => c.tool)).toEqual(["bad", "good"]);
  expect(went.steps.map((s) => s.status)).toEqual(["failed", "ok", "failed"]);
  expect(went.steps[2]!.text).toBe("step a failed");
  expect(went.failed).toBe(2);
});

test("a guarded invoker that throws is a failed step, and the batch reaches tools only through it", async () => {
  const seen: string[] = [];
  const invoke: PtcInvoke = async (tool) => {
    seen.push(tool);
    throw new Error("approval denied");
  };
  const result = await runPtcBatch(plan({ steps: [{ id: "a", tool: "shell", args: { cmd: "ls" } }] }), { invoke, envValues: [] });
  expect(seen).toEqual(["shell"]);
  expect(result.steps[0]).toMatchObject({ status: "failed", text: "approval denied" });
  expect(result.ok).toBe(false);
});

test("an abort stops the step in flight and every step after it", async () => {
  const outer = new AbortController();
  const tools: string[] = [];
  const invoke: PtcInvoke = (tool) => {
    tools.push(tool);
    if (tool === "slow") {
      outer.abort();
      return new Promise(() => {});
    }
    return Promise.resolve({ ok: true, text: "done" });
  };
  const result = await runPtcBatch(plan({ steps: [
    { id: "a", tool: "fast", args: {} }, { id: "b", tool: "slow", args: {}, continueOnError: true }, { id: "c", tool: "fast", args: {} },
  ] }), { invoke, envValues: [], signal: outer.signal });
  expect(tools).toEqual(["fast", "slow"]);
  expect(result.aborted).toBe(true);
  expect(result.ok).toBe(false);
  expect(result.steps.map((s) => s.status)).toEqual(["ok", "failed", "skipped"]);
  expect(result.summaryText).toContain("stopped: aborted");
});

test("an already aborted signal runs no step", async () => {
  const { calls, invoke } = recorder({ t: () => ({ ok: true, text: "x" }) });
  const result = await runPtcBatch(plan({ steps: [{ id: "a", tool: "t", args: {} }] }), { invoke, envValues: [], signal: AbortSignal.abort() });
  expect(calls).toEqual([]);
  expect(result.steps[0]!.status).toBe("skipped");
});

test("timeoutMs stops the batch and passes an aborted signal to the step in flight", async () => {
  let signalSeen: AbortSignal | undefined;
  const tools: string[] = [];
  const invoke: PtcInvoke = (tool, _args, signal) => {
    tools.push(tool);
    signalSeen = signal;
    return new Promise(() => {});
  };
  const result = await runPtcBatch(plan({ timeoutMs: 20, steps: [
    { id: "a", tool: "hang", args: {} }, { id: "b", tool: "next", args: {} },
  ] }), { invoke, envValues: [] });
  expect(tools).toEqual(["hang"]);
  expect(signalSeen?.aborted).toBe(true);
  expect(result.aborted).toBe(true);
  expect(result.steps.map((s) => s.status)).toEqual(["failed", "skipped"]);
  expect(result.summaryText).toContain("timed out after 20 ms");
});

test("secrets are scrubbed from outputs, chained arguments and the report", async () => {
  const { calls, invoke } = recorder({
    leak: () => ({ ok: true, text: `value ${SECRET} and GEMINI_API_KEY=${SECRET}` }),
    use: (args) => ({ ok: false, text: `failed with ${String(args.x)} ${SECRET}` }),
  });
  const result = await runPtcBatch(plan({ steps: [
    { id: "a", tool: "leak", args: {} }, { id: "b", tool: "use", args: { x: "$steps.a.text" } },
  ] }), { invoke, envValues: [SECRET] });
  expect(JSON.stringify(calls[1]!.args)).not.toContain(SECRET);
  for (const step of result.steps) expect(step.text).not.toContain(SECRET);
  expect(result.summaryText).not.toContain(SECRET);
  expect(result.summaryText).toContain("[secret]");
});

test("each step output and the whole report are capped", async () => {
  const big = "x".repeat(PTC_STEP_OUTPUT_CAP + 500);
  const { invoke } = recorder({ big: () => ({ ok: true, text: big }) });
  const steps = Array.from({ length: 5 }, (_, i) => ({ id: `s${i}`, tool: "big", args: {} }));
  const result = await runPtcBatch(plan({ steps }), { invoke, envValues: [] });
  for (const step of result.steps) {
    expect(step.text.length).toBe(PTC_STEP_OUTPUT_CAP);
    expect(step.truncated).toBe(true);
  }
  expect(result.summaryText.length).toBeLessThanOrEqual(PTC_TOTAL_OUTPUT_CAP);
  expect(result.summaryText.endsWith(`[report truncated at ${PTC_TOTAL_OUTPUT_CAP} characters]`)).toBe(true);
  expect(result.summaryText).toContain(`[output truncated at ${PTC_STEP_OUTPUT_CAP} characters]`);
});
