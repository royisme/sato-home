// The approval gate of the pi backend (src/executor/pi.ts). pi loads this file with `-e`; every tool
// call pi is about to run passes through the `tool_call` hook, which can block it
// (pi `docs/extensions.md`, "Tool Events").
//
// The decision itself is src/claude/policy.ts, the one scope every backend uses; this file only
// translates. pi's built-in tools are lowercase and name their path `path` (read/write/edit) while
// the policy speaks the Claude names (`Read`, `Write`, `Edit`, `Bash`) and `file_path`. The policy is
// wrapped, never forked: a rule fixed there holds for every executor.
//
// In RPC mode `ctx.ui.confirm` becomes an `extension_ui_request` on pi's stdout and blocks until the
// client answers (pi `docs/rpc-extension-ui.md`); our client parks it as an `approval_request` event
// and answers through `TaskHandle.answer`. There is no timeout: an approval waits for the owner.
//
// One rule lives here and not only in the host (s-sbx-2): a path that can never be granted (the
// sandbox's denyRead list, any env file) is refused here, before anybody is asked. The model is told
// the host refused it — never that the owner denied it, because the owner was never asked — and the
// client is told with a fire-and-forget notification, so the owner hears the refusal line.

import { toolNotesRefusal, type NotesWrite } from "../agent/tool-notes.ts";
import { decide, type Scope, type Verdict } from "../claude/policy.ts";
import { target } from "../claude/scope.ts";
import { refusalOf } from "./protected-paths.ts";
import { scope } from "./task-scope.ts";

/** The slice of pi's `tool_call` event and extension context this file touches. */
type ToolCallEvent = { toolName: string; toolCallId?: string; input: Record<string, unknown> };
type ExtensionContext = {
  ui: {
    confirm(title: string, message: string): Promise<boolean>;
    /** Fire-and-forget: the client turns our refusal into a line for the owner. */
    notify?(message: string, type?: "info" | "warning" | "error"): void;
  };
};
type ExtensionApi = {
  on(
    event: "tool_call",
    handler: (
      event: ToolCallEvent,
      ctx: ExtensionContext,
    ) => Promise<{ block: true; reason?: string } | undefined>,
  ): void;
};

/** pi's tool name and its path argument, as the policy names them. */
const CLAUDE_SHAPE: Record<string, { tool: string; pathKey: string }> = {
  read: { tool: "Read", pathKey: "path" },
  write: { tool: "Write", pathKey: "path" },
  edit: { tool: "Edit", pathKey: "path" },
};

/** One policy input: the Claude name and `file_path`/`command` the policy reads. */
const asPolicyInput = (event: ToolCallEvent): { tool: string; input: unknown } => {
  if (event.toolName === "bash") return { tool: "Bash", input: { command: event.input.command } };
  const shape = CLAUDE_SHAPE[event.toolName];
  if (shape === undefined) return { tool: event.toolName, input: event.input };
  return { tool: shape.tool, input: { file_path: event.input[shape.pathKey] } };
};

/** The reason the client shows the owner; the whole input so a digest names this exact call. */
const dialog = (event: ToolCallEvent, verdict: Verdict) =>
  JSON.stringify({ tool: event.toolName, input: event.input, reason: verdict.reason });

/** The real path of a write or edit call, or undefined when the call names no path. */
const pathOf = (event: ToolCallEvent, taskScope: Scope): string | undefined => {
  const shape = CLAUDE_SHAPE[event.toolName];
  if (shape === undefined) return undefined;
  const file = event.input[shape.pathKey];
  if (typeof file !== "string") return undefined;
  return target(taskScope, file);
};

export default function (pi: ExtensionApi) {
  pi.on("tool_call", async (event, ctx) => {
    // Our own owner-facing tools (and report_progress, s-prog-6, which only reports) are not gated. ask_owner (s-ask-1) has no side effect: the gate
    // would ask the owner a second time, about the question instead of the call. host_exec asks the
    // host, which checks the command and raises its own card; a gate card on top would be a second one.
    // k-ctltools-1 / k-secret-2: the gateway serves web tools and run_feature directly, with no approval.
    if (event.toolName === "web_search" || event.toolName === "web_fetch" || event.toolName === "run_feature") return undefined;
    if (event.toolName === "ask_owner" || event.toolName === "host_exec" || event.toolName === "report_progress" || event.toolName === "report_finding") return undefined;
    const taskScope = scope();
    const { tool, input } = asPolicyInput(event);
    const verdict = decide(tool, input, taskScope);
    // Every verdict is reported (s-aud-1), allow rows too: the client persists one `ha_verdicts`
    // row per decision, so the card rate is a count and not an estimate. Fire-and-forget, like the
    // refusal notice below; the input is the policy's own shape (a path or a command), never a
    // file's content, and the host redacts before it stores.
    ctx.ui.notify?.(
      JSON.stringify({
        homeagent: "verdict",
        layer: "rule",
        tool,
        input,
        verdict: verdict.decision,
        reason: verdict.reason,
      }),
      "info",
    );
    if (verdict.decision === "allow") {
      // k-loadcap-1: pi validates file-tool arguments before this hook; this refusal is not owner-facing.
      const reason = event.toolName === "write" || event.toolName === "edit"
        ? toolNotesRefusal(taskScope, event.input as NotesWrite) : undefined;
      return reason === undefined ? undefined : { block: true, reason };
    }
    // A path that can never be granted: the host refuses it, so nobody is asked. The model is told
    // the truth (the host refused it), and the client is told with a notification, so the owner
    // hears the refusal line instead of silence.
    const file = pathOf(event, taskScope);
    if (file !== undefined) {
      const reason = refusalOf(file, taskScope.home, taskScope.root, event.toolName === "read" ? "read" : "write");
      if (reason !== undefined) {
        ctx.ui.notify?.(JSON.stringify({ homeagent: "refused", path: file, reason }), "warning");
        return { block: true, reason: `homeagent: ${file} is ${reason}; it can never be granted.` };
      }
    }
    if (verdict.decision === "deny") return { block: true, reason: verdict.reason };
    const allowed = await ctx.ui.confirm(`homeagent: ${event.toolName}`, dialog(event, verdict));
    return allowed ? undefined : { block: true, reason: "The owner denied this tool call." };
  });
}
