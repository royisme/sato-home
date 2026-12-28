// The skill library's host half (docs/skill-system-final-v2.md, s-loop-1). The executors own their
// skills: pi lists and reads the shared library natively and writes it with its own `write`/`edit`.
// This file only governs the scaffold: it migrates the old library directory once, creates `skills/`,
// the plugin manifest and `tool-notes/` when missing, and after a task runs the review round when one
// is due (agent/skill-review.ts). The library is the agent's like the rest of its home: the host
// keeps no copy of it, and a `.git` already in it is never read, changed or removed (r-libgit-1).
// Which of its files tool calls read and wrote is recorded in agent/library-use.ts (k-libuse-1). No skill format, parser or validator lives here: the
// executor's loader decides what is a skill. The library holds tool notes in `tool-notes/`, one
// note per file (k-toolnotes-1): the host builds their list and never writes a note's text.
//
// Callers: run.ts (`migrateSkillLibrary`, `ensureSkillLibrary`, `createSkillLoop`), agent/run-task.ts
// (`afterTask`), executor/brief.ts (`SKILL_NOTE`), agent/skill-review.ts
// (`libraryPathsOf`), verify/exec-cases.ts, verify/fixture.ts and scripts/e2e-*.ts
// (`ensureSkillLibrary`).

import { existsSync, mkdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { inside, library, target, type Scope } from "../claude/scope";
import type { RunTaskDeps } from "./run-task";
import { reviewDue, runSkillReview } from "./skill-review";
import { NOTES_DIR, RETIRED_FILE } from "./tool-notes";

/** `<workspace>/skill-lib` (its `skills/<slug>/SKILL.md` hold the skills), inside the agent's home. */
export const skillLibraryRoot = (workspaceRoot: string) => join(workspaceRoot, "skill-lib");

/**
 * s-lib-1: the library used to be `<workspace>/skills`. When `skill-lib` is absent and that directory
 * is the old library (a git repo with `skills/` and `archive/`), rename it once; never copy or delete.
 * Returns whether it renamed. Run before `ensureSkillLibrary`, which would create `skill-lib` empty.
 */
export function migrateSkillLibrary(workspaceRoot: string): boolean {
  const old = join(workspaceRoot, "skills");
  const isDir = (path: string) => existsSync(path) && statSync(path).isDirectory();
  if (existsSync(skillLibraryRoot(workspaceRoot))) return false;
  if (!existsSync(join(old, ".git")) || !isDir(join(old, "skills")) || !isDir(join(old, "archive"))) return false;
  renameSync(old, skillLibraryRoot(workspaceRoot));
  return true;
}

/** The library at startup: skills, the plugin manifest and the notes directory, each only when missing. */
export function ensureSkillLibrary(root: string): void {
  for (const dir of ["skills", ".claude-plugin"]) mkdirSync(join(root, dir), { recursive: true });
  const manifest = join(root, ".claude-plugin", "plugin.json");
  if (!existsSync(manifest)) writeFileSync(manifest, `${JSON.stringify({ name: "homeagent" })}\n`);
  // k-toolnotes-1: a skipped split must remain eligible at the next start.
  if (!existsSync(join(root, RETIRED_FILE))) mkdirSync(join(root, NOTES_DIR), { recursive: true });
}

/** r-brief-1: the executor's native skill loader and the host's ownership boundary. */
export const SKILL_NOTE = (root: string) =>
  `Skills: your skill library is \`${root}\`. The executor itself loads every \`${root}/skills/<slug>/SKILL.md\`: it lists each skill by the \`name\` and \`description\` in its front matter and reads the whole file when it uses one. A skill moved to \`${root}/archive/\` is outside \`skills/\`, so the executor no longer loads it and it leaves the brain's skill index. The host keeps no copy or history of \`${root}\`.`;

/** The scope the policy uses, so a path the policy lets a task write is a path this file names. */
export const scopeOf = (root: string, cwd: string): Scope => ({ root: cwd, cwd, home: homedir(), skillRoot: root });

/**
 * The real paths these `write` and `edit` calls (pi: `input.path`; Claude `Write` and `Edit`:
 * `input.file_path`) named under the library, never in its `.git`. `cwd` is where a relative
 * path starts.
 */
export function libraryWrites(root: string, cwd: string, calls: { tool: string; input?: unknown }[]): string[] {
  const scope = scopeOf(root, cwd);
  const skills = library(scope)!;
  const paths = new Set<string>();
  for (const call of calls) {
    if (!["write", "edit", "Write", "Edit"].includes(call.tool)) continue;
    const { path, file_path: filePath } = (call.input ?? {}) as { path?: unknown; file_path?: unknown };
    const named = path ?? filePath;
    if (typeof named !== "string") continue;
    const real = target(scope, named);
    if (inside(real, skills) && !inside(real, join(skills, ".git"))) paths.add(real);
  }
  return [...paths];
}

/**
 * The library paths this task's own tool calls named. Other tasks' paths and the executor's reads
 * are not here: `reviewDue` asks whether this task wrote a skill itself.
 */
export async function libraryPathsOf(db: SqliteDatabase, root: string, taskId: string): Promise<string[]> {
  const task = await db.get<{ worktree_path: string }>("SELECT worktree_path FROM ha_tasks WHERE id = ?", taskId);
  if (task === undefined) throw new Error(`unknown task ${taskId}`);
  const events = await db.all<{ payload: string }>(
    "SELECT payload FROM ha_task_events WHERE task = ? AND kind = 'tool_use' ORDER BY seq",
    taskId,
  );
  return libraryWrites(root, task.worktree_path, events.map(({ payload }) => JSON.parse(payload) as { tool: string; input?: unknown }));
}

/** What runs after a task: one review round when it is due, and nothing else. */
export function createSkillLoop(deps: {
  database: SqliteDatabase;
  root: string;
  /** What the review fork runs on: the task layer's own launch, clock and pacing. */
  review: Pick<RunTaskDeps, "startExecutor" | "now" | "sleep" | "executorModel">;
  onStage?(stage: string, fields?: Record<string, unknown>): void;
}): { afterTask(taskId: string): Promise<void> } {
  return {
    async afterTask(taskId) {
      if (!(await reviewDue(deps.database, deps.root, taskId))) return;
      await runSkillReview({ ...deps.review, db: deps.database, root: deps.root }, taskId);
    },
  };
}
