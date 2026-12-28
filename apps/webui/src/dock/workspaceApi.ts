// The Artifact Dock's reads of a space's workspace (k-webui-artifact-1): `GET /api/workspace/files`, `/file`, `/diff`
// and `/tasks` (`apps/gateway/src/channels/page/workspace.ts`). Each answer is checked once here and passed inward
// typed; a failed read rejects with the server's reason.
//
// Callers: `FilesTab.tsx`, `TasksTab.tsx`. A test passes its own `fetch` and token.
import type { ChatApiDeps } from "../api";
import { isNumber, isObject, isString } from "../api-validate";

export type WorkspaceEntry = { name: string; path: string; kind: "dir" | "file"; bytes?: number };
export type WorkspaceListing = { rootExists: boolean; sub: string; entries: WorkspaceEntry[] };
export type WorkspaceFile = { path: string; name: string; bytes: number; truncated: boolean; content: string };
export type WorkspaceDiff = { available: boolean; status: string; diff: string; truncated: boolean };
export type WorkspaceTask = { id: string; state: string; objective: string; executor: string; updatedAt: number };

const isBool = (value: unknown): value is boolean => typeof value === "boolean";

export const isWorkspaceEntry = (value: unknown): value is WorkspaceEntry =>
  isObject(value) &&
  isString(value.name) &&
  isString(value.path) &&
  (value.kind === "dir" || value.kind === "file") &&
  (value.bytes === undefined || isNumber(value.bytes));

export const isWorkspaceListing = (value: unknown): value is WorkspaceListing =>
  isObject(value) &&
  isBool(value.rootExists) &&
  isString(value.sub) &&
  Array.isArray(value.entries) &&
  value.entries.every(isWorkspaceEntry);

export const isWorkspaceFile = (value: unknown): value is WorkspaceFile =>
  isObject(value) &&
  isString(value.path) &&
  isString(value.name) &&
  isNumber(value.bytes) &&
  isBool(value.truncated) &&
  isString(value.content);

export const isWorkspaceDiff = (value: unknown): value is WorkspaceDiff =>
  isObject(value) &&
  isBool(value.available) &&
  isString(value.status) &&
  isString(value.diff) &&
  isBool(value.truncated);

export const isWorkspaceTask = (value: unknown): value is WorkspaceTask =>
  isObject(value) &&
  isString(value.id) &&
  isString(value.state) &&
  isString(value.objective) &&
  isString(value.executor) &&
  isNumber(value.updatedAt);

const isTaskList = (value: unknown): value is { tasks: WorkspaceTask[] } =>
  isObject(value) && Array.isArray(value.tasks) && value.tasks.every(isWorkspaceTask);

/** One GET of a workspace route with the conv, the extra parameters and the token; the answer checked by `valid`. */
async function read<T>(
  deps: ChatApiDeps,
  route: string,
  conv: string,
  extra: Record<string, string>,
  valid: (value: unknown) => value is T,
): Promise<T> {
  const params = new URLSearchParams({ conv, ...extra, token: deps.token() });
  const url = `/api/workspace/${route}?${params.toString()}`;
  const response = await deps.fetch(url);
  if (!response.ok) {
    const reason = (await response.text()).trim();
    throw new Error(reason === "" ? `${response.status} ${response.statusText}`.trim() : reason);
  }
  const body: unknown = await response.json();
  if (!valid(body)) throw new Error(`unexpected answer from /api/workspace/${route}`);
  return body;
}

/** One folder of the space; `sub` is relative to the space's root ("" for the root). */
export const fetchFiles = (deps: ChatApiDeps, conv: string, sub: string): Promise<WorkspaceListing> =>
  read(deps, "files", conv, sub === "" ? {} : { sub }, isWorkspaceListing);

/** One text file of the space, capped and scrubbed by the gateway. */
export const fetchFile = (deps: ChatApiDeps, conv: string, path: string): Promise<WorkspaceFile> =>
  read(deps, "file", conv, { path }, isWorkspaceFile);

/** The space repository's `git status --short` and diff, or `available: false`. */
export const fetchDiff = (deps: ChatApiDeps, conv: string): Promise<WorkspaceDiff> =>
  read(deps, "diff", conv, {}, isWorkspaceDiff);

/** The room's recent tasks, active first. */
export const fetchTasks = async (deps: ChatApiDeps, conv: string): Promise<WorkspaceTask[]> =>
  (await read(deps, "tasks", conv, {}, isTaskList)).tasks;

/** A size as the dock shows it: bytes, KB with one decimal, or MB with one decimal. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** The breadcrumb of a relative path: each step's label and the path it opens ("" is the root). */
export function crumbsOf(sub: string): { label: string; path: string }[] {
  const parts = sub === "" ? [] : sub.split("/");
  return parts.map((label, index) => ({ label, path: parts.slice(0, index + 1).join("/") }));
}

/** How a diff line is styled: an added, removed or hunk line, or plain context. */
export function diffLineKind(line: string): "add" | "del" | "hunk" | "meta" | "plain" {
  if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff ") || line.startsWith("index "))
    return "meta";
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "del";
  if (line.startsWith("@@")) return "hunk";
  return "plain";
}
