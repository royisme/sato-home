// Purpose: `run_tool_batch` (k-ptc-1) is a deferred, replay-unsafe tool whose description states its bounds, refuses
// an unsafe plan before any call, runs a valid plan only through the host's guarded invoker with its secrets scrubbed,
// and answers plainly when no host is set. No test calls a model or the network.
import { expect, test } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { PTC_DEFAULT_TIMEOUT_MS, PTC_MAX_STEPS, PTC_STEP_OUTPUT_CAP, PTC_TOTAL_OUTPUT_CAP, type PtcInvoke } from "../executor/ptc";
import { api, outputText } from "./conversation-fixture";
import { createPtcTool, PTC_DESCRIPTION, PTC_TOOL_NAME, type PtcHost } from "./ptc-tool";

const SECRET = ["fixture", "value", "yank", "8888"].join("-");

const run = async (host: PtcHost | undefined, args: unknown) =>
  outputText(await createPtcTool(() => host).execute(args as never, api("call-1"), BACKGROUND_CONTEXT));

test("the registration is deferred, replay-unsafe and states its bounds", () => {
  const tool = createPtcTool(() => undefined);
  expect(tool.name).toBe(PTC_TOOL_NAME);
  expect(tool.name).toBe("run_tool_batch");
  expect(tool.deferred).toBe(true);
  expect(tool.replay).toBe("unsafe");
  for (const fact of [String(PTC_MAX_STEPS), String(PTC_DEFAULT_TIMEOUT_MS), String(PTC_STEP_OUTPUT_CAP), String(PTC_TOTAL_OUTPUT_CAP), "$steps.<id>.text", "$steps.<id>.json.<dot.path>", "continueOnError", "in order"]) {
    expect(PTC_DESCRIPTION).toContain(fact);
  }
});

test("with no host the tool says so", async () => {
  expect(await run(undefined, { steps: [{ id: "a", tool: "t", args: {} }] })).toBe("Tool batches are not available here.");
});

test("an unsafe plan is refused before the invoker is called", async () => {
  const calls: string[] = [];
  const invoke: PtcInvoke = async (tool) => {
    calls.push(tool);
    return { ok: true, text: "x" };
  };
  const answer = await run({ invoke, envValues: () => [] }, { steps: [{ id: "a", tool: "run_tool_batch", args: {} }] });
  expect(answer).toStartWith("refused:");
  expect(calls).toEqual([]);
});

test("a valid plan runs through the guarded invoker, a refusal propagates, and secrets are scrubbed", async () => {
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  const invoke: PtcInvoke = async (tool, args) => {
    calls.push({ tool, args });
    if (tool === "denied") return { ok: false, text: "blocked by policy" };
    return { ok: true, text: JSON.stringify({ path: "notes.md", token: SECRET }) };
  };
  const answer = await run({ invoke, envValues: () => [SECRET] }, {
    steps: [
      { id: "find", tool: "search", args: { q: "notes" } },
      { id: "open", tool: "denied", args: { path: "$steps.find.json.path" } },
      { id: "after", tool: "search", args: {} },
    ],
    timeout_ms: 5_000,
  });
  expect(calls.map((c) => c.tool)).toEqual(["search", "denied"]);
  expect(calls[1]!.args).toEqual({ path: "notes.md" });
  expect(answer).toContain("blocked by policy");
  expect(answer).toContain("[after] search skipped");
  expect(answer).not.toContain(SECRET);
});
