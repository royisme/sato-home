// The task scope as a pi child sees it: built from the environment pi-session.ts passes and from pi's
// cwd. Callers: executor/pi-approval-ext.ts (every tool call) and executor/pi-mcp-ext.ts (the load
// guard over the agent's MCP servers, k-ext-1), so both extensions judge with one scope (G5).
// Moved unchanged out of pi-approval-ext.ts (k-ext-1). Tests set the environment before import.

import { compileOwnerStops } from "../claude/hard-stops.ts";
import type { OwnerHardStop, Scope } from "../claude/policy.ts";

/** The owner's standing Bash rules (s-sbx-5), passed by pi-session.ts as JSON; an invalid one is skipped. */
const ownerStops = (): OwnerHardStop[] => {
  try {
    return compileOwnerStops(JSON.parse(process.env.HOMEAGENT_HARD_STOPS ?? "[]"));
  } catch {
    return [];
  }
};

export const OWNER_STOPS = ownerStops();

/** The task's scope: pi runs in the task's directory, and the client passed the rest in the env (the agent home, the skill library, the sandbox flag). */
export const scope = (): Scope => {
  const skillRoot = process.env.HOMEAGENT_SKILL_ROOT;
  return {
    // The agent home is the allow boundary; without it the boundary is the task's own directory.
    root: process.env.HOMEAGENT_SCOPE_ROOT ?? process.cwd(),
    cwd: process.cwd(),
    home: process.env.HOMEAGENT_HOME ?? process.env.HOME ?? "",
    // Set by pi-session.ts only when the child runs under srt: absent is "not sandboxed" (s-sbx-3).
    sandboxed: process.env.HOMEAGENT_SANDBOXED === "1",
    // Set only when the child runs on the host with no sandbox, the default (s-open-1).
    open: process.env.HOMEAGENT_OPEN === "1",
    ...(OWNER_STOPS.length === 0 ? {} : { ownerStops: OWNER_STOPS }),
    ...(skillRoot === undefined ? {} : { skillRoot }),
  };
};
