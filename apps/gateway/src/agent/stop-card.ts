// The stop card (s-prog-3): the message for a task the host stopped (the stall watchdog's or the time
// cap's stop, the session kept). Every fact is the host's own: the task row, the event log and the
// task directory. The model writes none of it. The same call stores the one sentence a "continue"
// resumes the session with (`ha_tasks.stop_note`, read by `resumeParkedTask`).
// Callers: agent/run-task.ts (the stop branch); the buttons are channels/telegram/telegram-stop.ts.

import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { config } from "../config";
import type { PendingTool } from "../executor/types";
import { isGitRepository, spawnCommand } from "./checks";
import { STOP_LINES, type StopWhy } from "./stop-lines";
import type { RunTaskDeps } from "./run-task";

export type DiskFacts =
  | { kind: "git"; changed: number; first: string[] }
  | { kind: "unavailable" }
  | { kind: "files"; count: number; bytes: number; newest: string | undefined };

/** How many `git status --porcelain` lines the card names. */
const GIT_SAMPLE = 3;

/** Files in `dir` (not `.git`, not `node_modules`) modified after `sinceMs`. */
const filesSince = (dir: string, sinceMs: number): { name: string; size: number; at: number }[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === ".git" || entry.name === "node_modules") return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return filesSince(path, sinceMs);
    if (!entry.isFile()) return [];
    const stat = statSync(path);
    return stat.mtimeMs > sinceMs ? [{ name: entry.name, size: stat.size, at: stat.mtimeMs }] : [];
  });

/** What is on disk: `git status --porcelain` in a repository, else the files newer than the start. */
export async function readDisk(
  dir: string,
  sinceMs: number,
  deps: Pick<RunTaskDeps, "run" | "isRepository">,
): Promise<DiskFacts> {
  if ((deps.isRepository ?? isGitRepository)(dir)) {
    const status = await (deps.run ?? spawnCommand)(["git", "status", "--porcelain"], dir, 10_000).catch(() => undefined);
    // A failed git (exit 128, no git) says nothing about the disk: its error lines are not changes.
    if (status === undefined || status.exitCode !== 0) return { kind: "unavailable" };
    const lines = status.output.split("\n").filter((line) => line !== "");
    return { kind: "git", changed: lines.length, first: lines.slice(0, GIT_SAMPLE) };
  }
  // A task directory already removed has nothing on disk to report.
  const files = existsSync(dir) ? filesSince(dir, sinceMs) : [];
  const newest = files.reduce<(typeof files)[number] | undefined>((a, b) => (a === undefined || b.at > a.at ? b : a), undefined);
  return { kind: "files", count: files.length, bytes: files.reduce((sum, file) => sum + file.size, 0), newest: newest?.name };
}

/**
 * Build the card for a task just parked in `needs_attention` and store the resume sentence. `stopped`
 * is the tool calls that were running when the host interrupted the executor (a copy taken before the
 * interrupt, because the cancel clears them).
 */
export async function stopCard(
  deps: Pick<RunTaskDeps, "database" | "now" | "language" | "run" | "isRepository">,
  taskId: string,
  why: StopWhy,
  stopped: PendingTool[],
): Promise<string> {
  const row = (await deps.database.get<{ title: string | null; objective: string; worktree_path: string; created_at: number }>(
    "SELECT title, objective, worktree_path, created_at FROM ha_tasks WHERE id = ?",
    taskId,
  ))!;
  const calls = await deps.database.all<{ payload: string }>(
    "SELECT payload FROM ha_task_events WHERE task = ? AND kind = 'tool_use' ORDER BY seq",
    taskId,
  );
  const lastTool = calls.length === 0 ? undefined : (JSON.parse(calls[calls.length - 1]!.payload) as { tool?: string }).tool;
  const lines = STOP_LINES[deps.language?.() ?? config.language];
  const commands = stopped.map((tool) => `${tool.kind}${tool.timeoutS === undefined ? "" : ` (timeout ${tool.timeoutS} s)`}`);
  await deps.database.run("UPDATE ha_tasks SET stop_note = ? WHERE id = ?", lines.sentence(why, commands), taskId);
  return lines.card({
    title: row.title?.trim() || row.objective.trim().split("\n")[0]!.trim(),
    minutes: Math.round((deps.now() - row.created_at) / 60_000),
    toolCalls: calls.length,
    lastTool,
    disk: await readDisk(row.worktree_path, row.created_at, deps),
    why,
  });
}
