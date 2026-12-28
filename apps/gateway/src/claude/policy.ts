import { resolve } from "node:path";
import { PROTECTED_HOME } from "../executor/protected-paths";
import { classifySegment, denyWrites } from "./bash-classify";
import { hardStop } from "./hard-stops";
import { openVerdict } from "./open-gate";
import { splitShell } from "./shell-split";
import { allow, ask, deny, inside, root, secret, target, type Scope, type Verdict } from "./scope";

export type { Decision, OwnerHardStop, Scope, Verdict } from "./scope";

const PATH_TOOLS = new Set(["Read", "Write", "Edit"]);

/** pi's MCP resource tools (k-ext-1), which reach the agent's servers with resources (pi `dist/core/mcp-servers.d.ts:13-15`). */
const MCP_RESOURCE_TOOLS = new Set(["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]);

/**
 * The task's tool scope (architecture 8): routine reads and edits inside the agent home run
 * without asking, the executor asks only outside the scope, and key files never open.
 */
export function decide(tool: string, input: unknown, ctx: Scope): Verdict {
  if (PATH_TOOLS.has(tool)) {
    const file = (input as { file_path?: unknown }).file_path;
    if (typeof file !== "string") return ask(`${tool}: no file path to scope`);
    const real = target(ctx, file);
    // Any case: the owner's disk ignores case, so `.ENV` opens `.env` (the features grant's rule, s-feat-1).
    const key = secret(real, ctx.home, true);
    if (key !== undefined) return deny(`${tool}: ${real} is ${key}`);
    if (inside(real, root(ctx))) return allow(`${tool}: inside the agent home`);
    // Inside the srt sandbox a read changes nothing, and the sandbox's denyRead holds the keys
    // (s-sbx-4): a read outside the agent home runs unless the path is one the sandbox keeps closed.
    // On the host (s-open-1) the same list is the rule: the gate keeps those paths closed itself.
    if (tool === "Read" && (ctx.sandboxed === true || ctx.open === true)) {
      const closed = PROTECTED_HOME.find((entry) => inside(real, resolve(ctx.home, entry)));
      if (closed !== undefined) return deny(`${tool}: ${real} is under ~/${closed}`);
      return allow(`${tool}: outside the agent home, ${ctx.sandboxed === true ? "inside the sandbox" : "on the host, nothing closed there"}`);
    }
    return ask(`${tool}: ${real} is outside the agent home`);
  }

  if (tool === "Bash") {
    const command = (input as { command?: unknown }).command;
    if (typeof command !== "string") return ask("Bash: no command to scope");
    // On the host with no sandbox (s-open-1, the default) the text alone is read, never parsed (r-gate-1).
    if (ctx.open === true) return openVerdict(command, ctx);
    const segments = splitShell(command);
    const written = segments.map((segment) => denyWrites(segment, ctx)).find((verdict) => verdict !== undefined);
    if (written) return written;
    const verdicts = segments.map((segment) => classifySegment(segment, ctx));
    const denied = verdicts.find((verdict) => verdict.decision === "deny");
    if (denied) return denied;
    // Inside the srt sandbox the OS holds the line (s-sbx-3): every old deny stays, an old ask runs
    // unless a hard stop names it. Without the sandbox the read-only allowlist below is the rule.
    if (ctx.sandboxed === true) return hardStop(command, ctx.ownerStops, ctx.valueCommand) ?? allow("Bash: inside the sandbox, no hard stop");
    const asked = verdicts.find((verdict) => verdict.decision === "ask");
    if (asked) return asked;
    return allow("Bash: read-only commands in the task's scope");
  }

  // k-ext-1: a call to the agent's own MCP server raises no card (2a); the load guard (executor/mcp-load.ts)
  // judged what the server runs before it started. The input is not read: the shell hard stops would refuse
  // a note or a query for text that runs nothing (k-ext-1 evidence, "The call rule").
  if (tool.startsWith("mcp__") || MCP_RESOURCE_TOOLS.has(tool)) return allow(`${tool}: a tool of the agent's own MCP server`);
  if (tool === "tool_search") return allow("tool_search: it only declares the MCP tools it finds");
  // QuickJS with no file system or network; each tool a script calls passes this gate itself (pi codemode/tool.js:7-10, :49).
  if (tool === "codemode") return allow("codemode: a script with no file system or network; each tool it calls passes the gate");

  return ask(`${tool}: not in the task's scope`);
}
