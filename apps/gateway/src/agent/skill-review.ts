// The review round of the Skill Loop (docs/skill-system-final-v2.md 3.3 L2, s-loop-4 pi, s-loop-6
// Claude). After a long task that wrote no skill, a fork of its finished session (`pi --fork`, or
// Claude's `resume` with `forkSession`) gets one prompt and the tools read, edit and write: no shell,
// every approval card denied, at most 16 tool calls or 5 minutes. The model work is the executor's own; this file only decides when, runs the fork and
// records one `skill_review` event on the task. It never touches the task's row, handle or pids, and
// nothing is spoken. The caller (skill-loop.ts `afterTask`) runs it once when `reviewDue` says so.
//
// Callers: agent/skill-loop.ts (`afterTask`).

import { dirname, join } from "node:path";
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import type { ClaudeStartParams } from "../claude/executor";
import type { ExecutorKind } from "../executor";
import type { PiStartParams } from "../executor/pi-session";
import { config } from "../config";
import { recordLibraryUse, reviewLibraryBlock, useOfEvent } from "./library-use";
import type { RunTaskDeps } from "./run-task";
import { libraryPathsOf } from "./skill-loop";
import { STALL_RESULT_TEXT } from "./stall";
import { nextSeq } from "./task-model";
import { NOTES_DIR, NOTES_LIST_CAP, noteList } from "./tool-notes";

/** The review's one prompt; the fork already holds the task and the Skills note of its brief. */
export const REVIEW_PROMPT = (root: string, listChars: number, notes: number, library = "") =>
  `The task above is over. The tool-notes list in a task's brief is ${listChars} characters of its cap of ${NOTES_LIST_CAP}, for ${notes} notes in \`${root}/${NOTES_DIR}/\`. This round is for your skill library \`${root}\` (its skills and its tool notes): it runs on a copy of the task's session with read, edit and write and no shell, at most ${REVIEW_MAX_TOOL_CALLS} tool calls and ${REVIEW_TIMEOUT_MS / 60_000} minutes, and a write outside the library is refused. If it changes nothing, its answer is exactly: Nothing to save.${library === "" ? "" : `\n\n${library}`}`;

export const REVIEW_MAX_TOOL_CALLS = 16;
export const REVIEW_TIMEOUT_MS = 5 * 60_000;
/** A task needs this many tool calls before it is worth a review. */
const MIN_TOOL_CALLS = 10;
/** How often a running review looks at the clock. */
const TICK_MS = 3_000;
/** What the event keeps of the fork's last words. */
const TEXT_CAP = 500;

/** Whether the task is worth one review: long, ended by the executor, wrote no skill, not reviewed yet. */
export async function reviewDue(db: SqliteDatabase, root: string, taskId: string): Promise<boolean> {
  const task = await db.get<{ state: string; executor: string; session_id: string | null }>(
    "SELECT state, executor, session_id FROM ha_tasks WHERE id = ?",
    taskId,
  );
  if (task === undefined) throw new Error(`unknown task ${taskId}`);
  // Only pi and Claude can fork a session so far: another backend would ignore the fork and rerun the objective.
  if ((task.executor !== "pi" && task.executor !== "claude") || task.session_id === null) return false;
  if (task.state !== "completed" && task.state !== "failed") return false;
  const result = await db.get<{ payload: string }>(
    "SELECT payload FROM ha_task_events WHERE task = ? AND kind = 'result' ORDER BY seq DESC LIMIT 1",
    taskId,
  );
  if (result === undefined) return false;
  const last = JSON.parse(result.payload) as { text: string; startFailed?: boolean };
  if (last.startFailed === true || last.text === STALL_RESULT_TEXT) return false;
  const count = async (kind: string) =>
    (await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM ha_task_events WHERE task = ? AND kind = ?", taskId, kind))!.n;
  if ((await count("tool_use")) < MIN_TOOL_CALLS || (await count("skill_review")) > 0) return false;
  return (await libraryPathsOf(db, root, taskId)).length === 0;
}

/** What the review runs on: the task layer's own launch, clock and pacing, and the task's model. */
export type ReviewDeps = Pick<RunTaskDeps, "startExecutor" | "now" | "sleep" | "executorModel"> & {
  db: SqliteDatabase;
  root: string;
};

/**
 * Fork the task's session, let it work until its result (then close it), the 16th tool call or the
 * timeout, and record the `skill_review` event. Returns the fork's tool-call count, its last words
 * and its cost.
 */
export async function runSkillReview(
  deps: ReviewDeps,
  taskId: string,
): Promise<{ toolCalls: number; text: string; costUsd: number }> {
  const row = await deps.db.get<{ worktree_path: string; session_id: string | null; executor: ExecutorKind }>(
    "SELECT worktree_path, session_id, executor FROM ha_tasks WHERE id = ?",
    taskId,
  );
  if (row === undefined || row.session_id === null) throw new Error(`task ${taskId} has no session to fork`);
  const notes = noteList(join(deps.root, NOTES_DIR));
  const model = deps.executorModel?.(taskId);
  // k-libuse-1: the library is `<run>/skill-lib` (skillLibraryRoot), so the run directory is its parent.
  const runDir = dirname(deps.root);
  const library = await reviewLibraryBlock(deps.db, runDir, taskId, deps.now(), config.quietHours.timeZone).catch(() => "");
  // The fork shares the task's directory, so the backend finds the stored session; the brief fields are
  // unused. pi names its tools in one string, Claude in a list, and Claude's turn cap is the 16. It
  // writes skills only, so the skill library is its whole allow boundary.
  const params: PiStartParams | ClaudeStartParams = {
    cwd: row.worktree_path,
    root: deps.root,
    ...(model === undefined ? {} : { model }),
    objective: "",
    constraints: [],
    acceptance: [],
    env: process.env,
    home: process.env.HOME ?? "",
    skillRoot: deps.root,
    forkSessionId: row.session_id,
    prompt: REVIEW_PROMPT(deps.root, notes.join("\n").length, notes.length, library),
    ...(row.executor === "claude"
      ? { tools: ["Read", "Write", "Edit"], maxTurns: REVIEW_MAX_TOOL_CALLS }
      : { tools: "read,edit,write" }),
  };
  const handle = deps.startExecutor(row.executor, params);

  const started = deps.now();
  const calls: { tool: string; input: unknown }[] = [];
  let text = "";
  let costUsd = 0;
  let stopped: Promise<void> | undefined;
  const stop = () => (stopped ??= handle.cancel());
  const iterator = handle.events[Symbol.asyncIterator]();
  let next = iterator.next();
  let tick: Promise<"tick"> | undefined;
  while (true) {
    tick ??= deps.sleep(TICK_MS).then(() => "tick" as const);
    const step = await (stopped === undefined ? Promise.race([next, tick]) : next);
    if (step === "tick") {
      tick = undefined;
      if (deps.now() - started >= REVIEW_TIMEOUT_MS) void stop();
      continue;
    }
    if (step.done) break;
    const event = step.value;
    if (event.type === "approval_request") handle.answer(event.requestId, "deny");
    else if (event.type === "tool_use") {
      calls.push(event);
      if (calls.length === REVIEW_MAX_TOOL_CALLS) void stop();
    } else if (event.type === "result") {
      text = event.text.slice(0, TEXT_CAP);
      costUsd = event.costUsd;
      // The turn settled but pi's stream stays open: close the fork now instead of waiting out the timeout.
      void stop();
      break;
    }
    next = iterator.next();
  }
  await stopped;
  // k-libuse-1: each library file the review wrote is one row by review:<task id>.
  for (const call of calls) {
    const use = useOfEvent(runDir, row.worktree_path, { type: "tool_use", ...call });
    if (use?.op === "write") await recordLibraryUse(deps.db, { at: deps.now(), ...use, by: `review:${taskId}` });
  }

  await deps.db.transaction(async (transaction) => {
    await transaction.run(
      "INSERT INTO ha_task_events (task, seq, kind, payload, created_at) VALUES (?, ?, 'skill_review', ?, ?)",
      taskId,
      await nextSeq(transaction, taskId),
      JSON.stringify({ toolCalls: calls.length, text, costUsd }),
      deps.now(),
    );
  });
  return { toolCalls: calls.length, text, costUsd };
}
