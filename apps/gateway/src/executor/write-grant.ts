import { Glob } from "bun";
import { dirname } from "node:path";
import type { SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import { decide } from "../claude/policy";
import { inside, root, target, type Scope } from "../claude/scope";
import { refusalOf } from "./protected-paths";
import type { StartTaskParams } from "./types";

/** The task's scope: the agent home, the task's directory and the owner's home. */
export const scopeOf = (task: StartTaskParams): Scope => ({
  root: task.root,
  cwd: task.cwd,
  home: task.home ?? task.env.HOME ?? "",
});

/**
 * The verdict for one path: grantable (it is outside the agent home and may be granted), never
 * grantable, or nothing to grant (it is inside the agent home already).
 */
export function grantOf(
  file: string,
  task: StartTaskParams,
  settings: SandboxRuntimeConfig,
  tool: "Write" | "Edit" = "Write",
): { path: string } | { denied: true } | undefined {
  const scope = scopeOf(task);
  const path = target(scope, file);
  const verdict = decide(tool, { file_path: file }, scope);
  if (verdict.decision === "deny") return { denied: true };
  // The paths the sandbox itself closes, and the directories a grant never names.
  if (refusalOf(path, scope.home, scope.root, "write") !== undefined) return { denied: true };
  // Check ancestors as well: a denied directory protects every file beneath it.
  const denies = [...settings.filesystem.denyRead, ...settings.filesystem.denyWrite];
  for (let at = path; ; at = dirname(at)) {
    if (denies.some((entry) => {
      const pattern = typeof entry === "string" ? target(scope, entry) : target(scope, entry.path);
      return typeof entry === "string" ? new Glob(pattern).match(at) : pattern === at;
    })) return { denied: true };
    if (at === dirname(at)) break;
  }
  return inside(path, root(scope)) ? undefined : { path };
}

/** A grant names one file from a write/edit call, never a model-supplied permission claim. */
export function writeGrant(
  tool: string, input: unknown, task: StartTaskParams, settings: SandboxRuntimeConfig,
): { path: string } | { denied: true } | undefined {
  if (tool !== "write" && tool !== "edit") return undefined;
  const file = (input as { path?: unknown } | null)?.path;
  if (typeof file !== "string") return { denied: true };
  return grantOf(file, task, settings, tool === "write" ? "Write" : "Edit");
}

/** The normalised path a write or edit call names, or undefined when it names none. */
export const grantPath = (
  tool: string, input: unknown, task: StartTaskParams,
): string | undefined => {
  if (tool !== "write" && tool !== "edit") return undefined;
  const file = (input as { path?: unknown } | null)?.path;
  if (typeof file !== "string") return undefined;
  return target(scopeOf(task), file);
};
