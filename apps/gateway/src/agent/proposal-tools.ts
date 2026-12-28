// `propose_action` controller tool (k-proactive-1): lets `self` or any brain turn package pre-staged
// isolated task changes or a checked argv command into a cross-day Proposal Card (`ha_requests` kind
// `proposal`, default 72h TTL) so unattended proactive work never blocks on instant policy denial or
// wakes the owner mid-night unless urgency is `interrupt`.
//
// Callers: `agent/tools.ts`, tests.

import { defineTool, type ConversationId } from "@earendil-works/pi-durable";
import { arr, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { createProposal, DEFAULT_PROPOSAL_TTL_HOURS, type ProposalHostDeps } from "./proposals";

const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });

export function createProposalTool(
  getDeps: () => ProposalHostDeps | undefined,
  convOf?: (id: ConversationId) => string | undefined,
) {
  return defineTool({
    name: "propose_action",
    description:
      "Create a durable Proposal Card for the owner from pre-computed work in an isolated staging task (task_id) and/or a checked non-shell command (apply_argv). The proposal stays answerable across days (ttl_hours, default 72) with no running executor process. urgency selects delivery: ambient updates the attention list silently, inbox posts a quiet card, interrupt alerts immediately. When the owner taps Allow, the host verifies the staged diff digest, applies the patch and/or runs apply_argv in target_dir, cleans up the staging directory and posts the real result to self. Returns the request_id, task_id and diff preview.",
    parameters: obj({
      title: str({ minLength: 1, maxLength: 60 }),
      summary: str({ minLength: 1, maxLength: 600 }),
      task_id: opt(str({ minLength: 1 })),
      target_dir: opt(str({ minLength: 1 })),
      apply_argv: opt(arr(str({ minLength: 1, maxLength: 240 }), { minItems: 1, maxItems: 24 })),
      urgency: opt(oneOf(["ambient", "inbox", "interrupt"])),
      ttl_hours: opt(int({ minimum: 1, maximum: 168 })),
    }),
    execute: async (args, api) => {
      const deps = getDeps();
      if (deps === undefined) return text("refused: proposals are not configured on this host.");
      const conv = convOf?.(api.conversationId) ?? null;
      const result = await createProposal(deps, {
        title: args.title,
        summary: args.summary,
        conv,
        ...(args.task_id === undefined ? {} : { taskId: args.task_id }),
        ...(args.target_dir === undefined ? {} : { targetDir: args.target_dir }),
        ...(args.apply_argv === undefined ? {} : { applyArgv: args.apply_argv }),
        ...(args.urgency === undefined ? {} : { urgency: args.urgency }),
        ttlHours: args.ttl_hours ?? DEFAULT_PROPOSAL_TTL_HOURS,
      });
      if (!result.ok) return text(`refused: ${result.refused}`);
      return text(
        `applied: proposal ${result.requestId} (task ${result.taskId}) queued (${args.urgency ?? "inbox"}, diff: ${result.diffPreview}).`,
      );
    },
  });
}
