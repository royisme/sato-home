// The executor fixture (s-verify-2): the scratch repo, the scratch sqlite in verify/ (reset before
// each run so only the last run stays, d-homefiles-1), the approvals and question bridges, the
// controller, the durable harness and the launch, taken out of ops/canary-task.ts so
// the canary and the executor cases (verify/exec-cases.ts) run the same loop. One call runs one
// task to its terminal state and returns the row the caller judges; once the task is over the
// harness runs its own check itself — it is the owner's own verifier (s-done-2), the task
// system runs no check at finish — and records the finding on the row. Only a test replaces the
// executor. Its own sqlite means it never holds ACTIVE_SQL in the real database and never reaches
// the owner's notifications.
//
// The scratch repo is a sibling of `home`, never inside it: the sandbox denies reading
// `~/.homeagent`, and a working directory under a denied path makes the executor fail at start
// (`uv_cwd` EPERM). It is removed in the `finally`, so no scratch repo is left behind.
// The case's skill library, when it has one, is inside the scratch repo, so it is removed with it.

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { Harness, createRegistry, defineExtension } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Approvals } from "../agent/approvals";
import { Questions } from "../agent/questions";
import { createExecTask, createLaunch } from "../agent/exec-task";
import type { RunTaskDeps } from "../agent/run-task";
import { createSkillLoop } from "../agent/skill-loop";
import { runChecks, CHECK_TIMEOUT_MS } from "../agent/checks";
import { SqliteTaskController } from "../agent/tasks";
import type { StartApi, StartParams } from "../agent/tools";
import { startTask } from "../claude/executor";
import { config } from "../config";
import { openDb } from "../db/open";
import type { ExecutorKind } from "../executor";
import { startPi } from "../executor/pi";
import type { TaskHandle } from "../executor/types";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** What a case that starts its own way needs: the fixture's sqlite, controller, api and repo. */
export type FixtureStart = {
  database: SqliteDatabase;
  controller: SqliteTaskController;
  startApi: StartApi;
  repo: string;
};

/** Runs before scratch repo cleanup; the sqlite stays in verify/ until the next run resets it. */
export type FixtureAfter = FixtureStart & { taskId: string };

/** One task to run in the fixture: its repo, its host check and its start params. */
export type FixtureTask = {
  /** The `~/.homeagent`-shaped home: the sqlite lives in it, the scratch repo beside it. */
  home: string;
  /** Names the scratch repo directory and the sqlite file. */
  projectId: string;
  /** The files written into the scratch repo before the first commit (relative path -> content). */
  repoFiles: Record<string, string>;
  /** The harness's own check argv, given the scratch run directory (outside the repo). */
  check: (runDir: string) => string[];
  /** The task to start, once the repo exists. */
  params?: (repo: string) => StartParams;
  /** Starts the task instead of `params` (the routine case: `fireDue` claims the seeded row). */
  start?: (start: FixtureStart) => Promise<{ taskId: string } | { refused: string }>;
  /**
   * Prepares the skill library the task shares (s-loop-1) inside the scratch repo and returns its
   * path: inside the task's root, as the agent's library is inside its home (`agent/skill-loop.ts`,
   * d-verifylib-1). It is removed with the repo.
   */
  skillRoot?: (repo: string) => string;
  /** The model the executor runs on; the caller gates it to the subscription route. */
  model: string;
  /** pi's tool list for this task (`-t`); absent, a task's usual list. The canary needs only `write`. */
  tools?: string;
  /** The backend the task runs on, which the task row stores and a review fork follows; absent, pi. */
  executor?: ExecutorKind;
  /** The real sandboxed launch; only a test scripts the executor. */
  startExecutor?: RunTaskDeps["startExecutor"];
  /** The caller's wiring of the question bridge: the ask case captures the card and answers it. */
  wireQuestions?: (bridge: Questions) => void;
  /** Runs before cleanup; its value is returned as `after` (the review case reviews the repo). */
  afterRun?: (after: FixtureAfter) => Promise<unknown>;
};

/** What one run ended with: the row and its events, read before the sqlite closes. */
export type FixtureResult = {
  /** The start's refusal, when the controller refused the task before it began. */
  refused?: string;
  taskId: string;
  state: string | null;
  acceptanceState: string | null;
  checkExitCode: number | null;
  checkOutputTail: string | null;
  lastEvidenceText: string;
  /** The progress events' texts, in order. */
  progress: string[];
  /** Every request row the run leaves: what was asked and how it ended. */
  requests: { kind: string; status: string; heardText: string | null; answeredVia: string | null }[];
  /** What `afterRun` returned, when the case asked for it. */
  after?: unknown;
};

const refused = (reason: string): FixtureResult => ({
  refused: reason,
  taskId: "",
  state: null,
  acceptanceState: null,
  checkExitCode: null,
  checkOutputTail: null,
  lastEvidenceText: "",
  progress: [],
  requests: [],
});

/** The real durable driver, sandboxed executor and host check; only tests replace the executor. */
export async function runFixtureTask(task: FixtureTask): Promise<FixtureResult> {
  const verifyDir = join(task.home, "verify");
  mkdirSync(verifyDir, { recursive: true });
  const dbPath = join(verifyDir, `${task.projectId}.sqlite`);
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${dbPath}${suffix}`, { force: true });
  // The scratch repo lives outside TMPDIR (a broken sandbox temp directory is diagnosed by srt's
  // own path) and beside `home`, never inside it (see the file comment).
  const runDir = mkdtempSync(`${task.home}-${task.projectId}-repo-`);
  const repo = join(runDir, "repo");
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: "pipe" });
  const db = await openDb(dbPath);
  let close = () => db.close();
  try {
    git("init", "-q", "-b", "main");
    for (const [file, content] of Object.entries(task.repoFiles)) {
      mkdirSync(dirname(join(repo, file)), { recursive: true });
      writeFileSync(join(repo, file), content);
    }
    git("add", "-A");
    git("-c", "user.name=homeagent-fixture", "-c", "user.email=fixture@localhost", "commit", "-qm", "fixture", "--allow-empty");
    const skillRoot = task.skillRoot?.(repo);
    const check = task.check(runDir);
    const startExecutor = task.startExecutor ?? ((kind, params) => {
      // A fixture task must exercise srt even when ordinary tasks explicitly disable it.
      try {
        if (kind === "claude") return startTask({ ...params, sandbox: "srt" });
        return startPi(task.tools === undefined ? params : { ...params, tools: task.tools }, { sandbox: "srt", model: task.model });
      } catch (error) {
        throw new Error(`sandbox startup failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
    const handles = new Map<string, TaskHandle>();
    const now = () => Date.now();
    const approvals = new Approvals({ database: db.database, now, quiet: config.quietHours, approvalMinutes: config.caps.approvalMinutes });
    const controller = new SqliteTaskController({
      // The scratch repo is both the task's home and its directory (the canary keeps srt above).
      database: db.database, root: repo, now, handles, executor: task.executor ?? "pi",
      launch: (launchTask, api) => launch(launchTask, api),
      announce: async (notification) => {
        if (notification.kind !== "approval_needed") return;
        // Name the card that fired (k-promptfail-2): a time cap is not an approval, and the fixed
        // wording hid a real cause for days.
        const request = notification.requestId === undefined ? undefined
          : await db.database.get<{ kind: string }>("SELECT kind FROM ha_requests WHERE id = ?", notification.requestId);
        const card = request === undefined ? "the fixture hit an owner card" : `the fixture hit an owner card (${request.kind})`;
        await controller.cancel(notification.taskId, card);
      },
    });
    const questions = new Questions({ database: db.database, now, quiet: config.quietHours, handles });
    task.wireQuestions?.(questions);
    const execTask = createExecTask({
      database: db.database, controller, approvals, questions,
      handles, now, sleep, startExecutor,
      root: repo, executorModel: () => task.model,
      ...(skillRoot === undefined ? {} : {
        skillRoot,
        skillLoop: createSkillLoop({
          database: db.database, root: skillRoot,
          review: { startExecutor, now, sleep, executorModel: () => task.model },
        }),
      }),
    });
    const registry = createRegistry();
    registry.install(defineExtension({ name: "fixture-exec", tasks: [execTask] }));
    const harness = await Harness.open(await SqliteStorage.open(db.database), { models: createModels(), registry }, BACKGROUND_CONTEXT);
    close = () => harness.close(BACKGROUND_CONTEXT);
    const conversation = await harness.createConversation({ ownership: { kind: "ownerless" } }, BACKGROUND_CONTEXT);
    let waitForTask = async () => {};
    const api: StartApi = {
      createTask: async (durableTask, input, options, context) => {
        const id = await conversation.commit((tx) => tx.createTask(durableTask, input, options), context);
        // waitForTask can return before a scheduled phase runs (architecture section 5).
        waitForTask = async () => {
          while ((await harness.getTask(id, context))!.state.status !== "terminal") await sleep(25);
        };
        return id;
      },
    };
    const launch = createLaunch({ database: db.database, controller, execTask, context: BACKGROUND_CONTEXT }, api);
    const started = task.start === undefined
      ? await controller.start(task.params!(repo))
      : await task.start({ database: db.database, controller, startApi: api, repo });
    if ("refused" in started) return refused(started.refused);
    harness.resume();
    await waitForTask();
    const row = await db.database.get<{
      state: string; acceptance_state: string; check_exit_code: number | null;
      check_output_tail: string | null; last_evidence_text: string;
      worktree_path: string;
    }>(
      "SELECT state, acceptance_state, check_exit_code, check_output_tail, last_evidence_text, worktree_path FROM ha_tasks WHERE id = ?",
      started.taskId,
    );
    // s-done-2: the task system runs no check when a task finishes — the executor verifies its own
    // work. This harness is the owner's own verifier, so it runs its check itself once
    // the task is over and records what it found on the row, exactly as the cases judge it.
    let acceptanceState = row?.acceptance_state ?? null;
    let checkExitCode = row?.check_exit_code ?? null;
    let checkOutputTail = row?.check_output_tail ?? null;
    if (row?.state === "completed") {
      const checks = await runChecks(row.worktree_path, check, { timeoutMs: CHECK_TIMEOUT_MS });
      acceptanceState = checks.passed ? "verified" : "failed";
      checkExitCode = checks.exitCode;
      checkOutputTail = checks.outputTail;
      await db.database.run(
        `UPDATE ha_tasks SET verification_json = ?, acceptance_state = ?, check_exit_code = ?, check_output_tail = ?
           WHERE id = ?`,
        JSON.stringify({ command: checks.command, exit_code: checks.exitCode, head: checks.head }),
        acceptanceState,
        checkExitCode,
        checkOutputTail,
        started.taskId,
      );
    }
    const progress = await db.database.all<{ payload: string }>(
      "SELECT payload FROM ha_task_events WHERE task = ? AND kind = 'progress' ORDER BY seq", started.taskId,
    );
    const requests = await db.database.all<{ kind: string; status: string; heard_text: string | null; answered_via: string | null }>(
      "SELECT kind, status, heard_text, answered_via FROM ha_requests ORDER BY created_at, rowid",
    );
    const after = task.afterRun === undefined ? undefined
      : await task.afterRun({
          database: db.database, controller, startApi: api, repo, taskId: started.taskId,
        });
    return {
      taskId: started.taskId,
      state: row?.state ?? null,
      acceptanceState,
      checkExitCode,
      checkOutputTail,
      lastEvidenceText: row?.last_evidence_text ?? "",
      progress: progress.map((event) => (JSON.parse(event.payload) as { text: string }).text),
      requests: requests.map(({ kind, status, heard_text, answered_via }) => ({
        kind, status, heardText: heard_text, answeredVia: answered_via,
      })),
      ...(after === undefined ? {} : { after }),
    };
  } finally {
    await close();
    rmSync(runDir, { recursive: true, force: true });
  }
}
