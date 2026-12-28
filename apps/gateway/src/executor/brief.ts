// The shared first prompt for both executor backends (r-brief-1): task facts and host contracts.
// Callers: executor/pi-session.ts and claude/executor.ts. Tests pass a temporary skill library.

import { DELIVERABLE_NOTE } from "../agent/deliverables";
import { FEATURES_NOTE } from "../agent/features";
import { SKILL_NOTE } from "../agent/skill-loop";
import { toolNotes } from "../agent/tool-notes";
import type { ExecutorKind } from "./index";
import type { McpLoadPlan } from "./mcp-load";
import { KEPT_ENV } from "./pi-env";
import { STALL_MS, TOOL_STALL_MS, TOOL_TIMEOUT_SLACK_MS } from "../agent/stall";

/** k-prog-1: states the stall watchdog's contract (s-stall-1), not a step. */
export const PROGRESS_NOTE =
  `If the task shows no activity (a message, a tool call, a tool's output or a report_progress call) for ${STALL_MS / 60000} minutes with no tool call running, ${TOOL_STALL_MS / 60000} minutes while a tool call without a timeout runs, or a bash call's timeout plus ${TOOL_TIMEOUT_SLACK_MS / 60000} minute, the host asks the owner whether to keep waiting; a routine ends instead.`;

/** r-brief-1: verification is the executor's decision; the host reports its result alone. */
export const VERIFY_NOTE =
  "The host runs no check when the task ends; the owner learns what was checked only from your result.";

/**
 * k-ext-1: the agent's MCP servers file and what this task's load guard did with it; a fact, nothing
 * to do (product.md K3). pi only: the Claude backend loads none of the agent's servers.
 */
export const MCP_NOTE = (file: string, plan: McpLoadPlan): string => {
  const kept = `${KEPT_ENV.slice(0, -1).join(", ")} and ${KEPT_ENV.at(-1)}`;
  const facts = `MCP servers: your servers are the "mcpServers" of ${file}, in pi's mcp.json format; a task loads the enabled ones when it starts, and a server whose command with its args, or whose "!command" value, fails the shell gate, or whose env, headers or oauth name a variable ($NAME or \${NAME}) outside ${kept}, or that has an "auth" field, is not started. A server that passed this check can still fail to start or connect; then its tools are absent. Tools are named mcp__<server>__<tool>.`;
  if (plan.missing === true) return `${facts} The file does not exist.`;
  if (plan.error !== undefined) return `${facts} The file was not read: ${plan.error}.`;
  const parts = [
    plan.servers.length > 0 ? `${plan.servers.map((server) => server.name).join(", ")} passed the check` : "",
    ...plan.refused.map((server) => `${server.name} refused: ${server.reason}`),
  ].filter(Boolean);
  return parts.length === 0 ? facts : `${facts} This task: ${parts.join("; ")}.`;
};

export type BriefInput = {
  objective: string;
  constraints: string[];
  acceptance: string[];
  cwd?: string;
  skillRoot?: string;
  featuresRoot?: string;
  sharedKeyNames?: string[];
  /** k-ext-1: the agent's MCP file and this task's load plan; pi-session.ts passes it, the Claude backend none. */
  mcp?: { file: string; plan: McpLoadPlan };
};

export const brief = (task: BriefInput, backend: ExecutorKind): string =>
  [
    task.objective,
    task.constraints.length > 0 ? `Constraints:\n${task.constraints.map((line) => `- ${line}`).join("\n")}` : "",
    task.acceptance.length > 0 ? `Acceptance:\n${task.acceptance.map((line) => `- ${line}`).join("\n")}` : "",
    backend === "pi" ? PROGRESS_NOTE : "",
    task.cwd === undefined || task.cwd === "" ? "" : `The task's working directory is ${task.cwd}.`,
    VERIFY_NOTE,
    DELIVERABLE_NOTE,
    task.skillRoot === undefined ? "" : SKILL_NOTE(task.skillRoot),
    task.skillRoot === undefined ? "" : toolNotes(task.skillRoot),
    backend === "pi" && task.featuresRoot !== undefined ? FEATURES_NOTE(task.featuresRoot, task.sharedKeyNames) : "",
    backend === "pi" && task.mcp !== undefined ? MCP_NOTE(task.mcp.file, task.mcp.plan) : "",
  ]
    .filter(Boolean)
    .join("\n\n");
