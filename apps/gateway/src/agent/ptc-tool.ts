// k-ptc-1: `run_tool_batch`, the deferred tool that runs a declarative step plan through `executor/ptc.ts`. Each step
// goes through the caller's guarded invoker, so it is held to the same gates as a single call. `host` is read at call
// time, as in `agent/provider-tools.ts`: a test that builds the tool alone passes none.
import { defineTool } from "@earendil-works/pi-durable";
import { arr, bool, int, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import {
  PTC_DEFAULT_TIMEOUT_MS, PTC_MAX_STEPS, PTC_STEP_OUTPUT_CAP, PTC_TOOL_NAME, PTC_TOTAL_OUTPUT_CAP, runPtcBatch, validatePtcPlan,
  type PtcInvoke,
} from "../executor/ptc";

export { PTC_TOOL_NAME };

export type PtcHost = { invoke: PtcInvoke; envValues: () => readonly string[] };

const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });

/** What `run_tool_batch` does (K5); the registration and its test share this text. */
export const PTC_DESCRIPTION =
  `Runs 1 to ${PTC_MAX_STEPS} tool calls in order in one call, each step {id, tool, args, continueOnError?}. id: a letter, then up to 31 letters, digits, _ or -, unique in the plan. args is a JSON object; a string in it that is exactly $steps.<id>.text becomes the whole text of an earlier step, exactly $steps.<id>.json.<dot.path> becomes the value at that path of the earlier step's text read as JSON ($steps.<id>.json alone is the whole value), and {{$steps.<id>.text}} or {{$steps.<id>.json.<dot.path>}} inside a longer string is replaced by that text (a non-string value as JSON). Only earlier steps can be named; a reference to a failed step, a missing path or text that is not JSON fails that step. Each step goes through the same checks, approvals and limits as a direct call of its tool. The batch stops at the first failed step unless that step has continueOnError true; later steps are reported as skipped. It stops starting steps after timeout_ms (default and maximum ${PTC_DEFAULT_TIMEOUT_MS} ms) or when the turn is cut. Secrets are removed from every output. Returns one report: each step's status and output, an output cut at ${PTC_STEP_OUTPUT_CAP} characters, the whole report at ${PTC_TOTAL_OUTPUT_CAP}. ${PTC_TOOL_NAME} cannot be a step.`;

export function createPtcTool(host: () => PtcHost | undefined) {
  return defineTool({
    name: PTC_TOOL_NAME,
    description: PTC_DESCRIPTION,
    parameters: obj({
      steps: arr(
        obj({ id: str({ minLength: 1 }), tool: str({ minLength: 1 }), args: unknown(), continueOnError: opt(bool()) }),
        { minItems: 1, maxItems: PTC_MAX_STEPS },
      ),
      timeout_ms: opt(int({ minimum: 1, maximum: PTC_DEFAULT_TIMEOUT_MS })),
    }),
    replay: "unsafe",
    deferred: true,
    execute: async (args, _api, context) => {
      const held = host();
      if (held === undefined) return text("Tool batches are not available here.");
      const checked = validatePtcPlan({ steps: args.steps, ...(args.timeout_ms === undefined ? {} : { timeoutMs: args.timeout_ms }) });
      if (!checked.ok) return text(`refused: ${checked.error}`);
      const result = await runPtcBatch(checked.plan, {
        invoke: held.invoke,
        envValues: held.envValues(),
        ...(context.abortSignal === undefined ? {} : { signal: context.abortSignal }),
      });
      return text(result.summaryText);
    },
  });
}
