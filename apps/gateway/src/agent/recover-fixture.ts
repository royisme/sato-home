// Recovery fixture: crash rows, injected time, fake processes and executor events.
import { openDb } from "../db/open";
import type { QuietHours } from "../reach/quiet";
import type { ExecutorKind } from "../executor";
import type { StartTaskParams, TaskEvent, TaskHandle } from "../executor/types";
import { Approvals } from "./approvals";
import { Questions, questionDigest } from "./questions";
import { recoverTasks, type RecoverDeps, type RecoverySummary } from "./recover";
import { SqliteTaskController } from "./tasks";

/** The agent home of the fixture's tasks; their rows name their own directory. */
const ROOT = "/tmp";
const QUIET: QuietHours = { start: "23:00", end: "08:00", timeZone: "America/Toronto" };
/** 2026-11-05 19:00Z is 14:00 in Toronto: outside quiet hours. */
export const START = Date.parse("2026-11-05T19:00:00Z");
export const HOUR = 60 * 60 * 1000;

/** The executor's pid on a real machine: `ps -o lstart=` prints exactly this for a live one. */
export const PID = 4242;
export const START_OF_PID = "Thu  5 Nov 10:00:00 2026";

/** The question an ask_owner call asked before the crash (k-askhold-1). */
export const ASKED = { question: "Upload the archive now?", options: ["Upload", "Wait"] };
/** When that question runs out: the two hours of `QUESTION_TTL_MS`, outside quiet hours. */
export const ASKED_EXPIRES = START + 2 * HOUR;

/** Let real work (promise chains, database writes) run. */
const settle = async (rounds = 1) => {
  for (let index = 0; index < rounds; index++) await new Promise<void>((resolve) => setTimeout(resolve, 0));
};

export const until = async (reached: () => boolean | Promise<boolean>) => {
  for (let round = 0; round < 200; round++) {
    if (await reached()) return;
    await settle();
  }
  throw new Error("condition not reached");
};

/** What the executor reports, as the driver sees it: events pushed, nothing spawned. */
type Stream = { handle: TaskHandle; push(event: TaskEvent): void; end(): void };

const stream = (calls: string[]): Stream => {
  const queue: TaskEvent[] = [];
  let wake: (() => void) | undefined;
  let finished = false;
  const handle: TaskHandle = {
    events: {
      async *[Symbol.asyncIterator]() {
        while (true) {
          const next = queue.shift();
          if (next !== undefined) {
            yield next;
            continue;
          }
          if (finished) return;
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      },
    },
    steer: async (text, mode) => {
      calls.push(`steer ${mode} ${text}`);
    },
    cancel: async () => {
      calls.push("cancel");
    },
    answer: (requestId, decision) => {
      calls.push(`answer ${requestId} ${decision}`);
    },
    sessionId: undefined,
  };
  return {
    handle,
    push: (event) => {
      queue.push(event);
      wake?.();
      wake = undefined;
    },
    end: () => {
      finished = true;
      wake?.();
      wake = undefined;
    },
  };
};

/** The row as a crash leaves it; every field the pass reads can be set. */
type Row = {
  state?: string;
  revision?: number;
  executor?: string;
  session_id?: string | null;
  executor_pid?: number | null;
  executor_pgid?: number | null;
  executor_pid_start?: string | null;
  in_flight_tool_seq?: number | null;
  timeout_at?: number | null;
  created_at?: number;
};

export const setup = async () => {
  const db = await openDb(":memory:");
  const clock = { now: START };
  const handles = new Map<string, TaskHandle>();
  const calls: string[] = [];
  const started: StartTaskParams[] = [];
  /** The backend each start named: the row's stored kind, which the pass must use. */
  const startedKinds: ExecutorKind[] = [];
  const streams: Stream[] = [];
  /** The process groups the pass signalled, and the pids `kill -0` would find. */
  const killed: number[] = [];
  const alive = new Set<number>();
  const startTimes = new Map<number, string>();
  const sleepers: (() => void)[] = [];

  const startExecutor = (kind: ExecutorKind, params: StartTaskParams): TaskHandle => {
    startedKinds.push(kind);
    started.push(params);
    const made = stream(calls);
    streams.push(made);
    params.onSpawn?.(PID, PID);
    return made.handle;
  };

  const controller = new SqliteTaskController({
    database: db.database,
    root: ROOT,
    now: () => clock.now,
    handles,
    launch: async () => {},
    // A goal round's check runs through this fake: nothing is spawned.
    run: async () => ({ exitCode: 0, output: "" }),
  });
  const approvals = new Approvals({
    database: db.database, now: () => clock.now, quiet: QUIET, approvalMinutes: 120,
    handles,
    // Wired as `real-tasks.ts` wires it: a question that runs out is cancelled through the handle.
    onQuestionExpired: (requestId, taskId) => handles.get(taskId)?.choose?.(requestId, undefined),
  });
  const questions = new Questions({ database: db.database, now: () => clock.now, quiet: QUIET, handles });
  const deps: RecoverDeps = {
    database: db.database,
    controller,
    approvals,
    questions,
    handles,
    startExecutor,
    root: ROOT,
    now: () => clock.now,
    sleep: (ms: number) =>
      new Promise<void>((resolve) => {
        void ms;
        sleepers.push(resolve);
      }),
    processStart: (pid) => startTimes.get(pid),
    killGroup: (pgid) => {
      killed.push(pgid);
      alive.delete(pgid);
    },
    isAlive: (pid) => alive.has(pid),
  };

  /** A row written the way a task of the previous process was left. */
  const insertTask = async (over: Row = {}) => {
    const id = crypto.randomUUID();
    await db.database.run(
      `INSERT INTO ha_tasks
         (id, project, request_key, objective, constraints, acceptance, state, revision, worktree_path,
          executor, session_id, executor_pid, executor_pgid, executor_pid_start, in_flight_tool_seq,
          timeout_at, created_at)
       VALUES (?, 'demo', ?, 'fix the failing check', '["no new dependencies"]', '["bun test passes"]',
               ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      `key-${id}`,
      over.state ?? "running",
      over.revision ?? 1,
      `/tmp/demo-wt/${id}`,
      over.executor ?? "claude",
      over.session_id ?? null,
      over.executor_pid ?? null,
      over.executor_pgid ?? null,
      over.executor_pid_start ?? null,
      over.in_flight_tool_seq ?? null,
      over.timeout_at ?? null,
      over.created_at ?? START,
    );
    return id;
  };

  /** The `tool_use` event `in_flight_tool_seq` points at. */
  const insertToolUse = async (taskId: string, seq: number, tool: string, input: unknown = { command: "bun test" }) => {
    await db.database.run(
      "INSERT INTO ha_task_events (task, seq, kind, payload, created_at) VALUES (?, ?, 'tool_use', ?, ?)",
      taskId,
      seq,
      JSON.stringify({ type: "tool_use", id: `toolu-${seq}`, tool, input }),
      START,
    );
  };

  /**
   * The pending request of an ask_owner question, written as `Questions.register` writes it: the
   * options in `input_redacted`, the digest over the question, the options and the revision.
   */
  const insertQuestion = async (taskId: string, revision: number) => {
    const requestId = `req-${crypto.randomUUID()}`;
    const digest = questionDigest(ASKED.question, ASKED.options, revision);
    await db.database.run(
      `INSERT INTO ha_requests
         (id, task, kind, task_revision, tool, input_redacted, action_digest, spoken_prompt, status,
          expires_at, created_at)
       VALUES (?, ?, 'question', ?, NULL, ?, ?, ?, 'pending', ?, ?)`,
      requestId,
      taskId,
      revision,
      JSON.stringify(ASKED.options),
      digest,
      ASKED.question,
      ASKED_EXPIRES,
      START,
    );
    return { requestId, digest };
  };

  /**
   * A crash while ask_owner waited (k-askhold-1): the call at seq 1 is the one with no result, the
   * `question` event follows it, and its request is pending on the row's revision.
   */
  const insertAskCrash = async () => {
    const revision = 2;
    const taskId = await insertTask({
      state: "waiting_user", revision, executor: "pi", session_id: "session-1", in_flight_tool_seq: 1,
    });
    await insertToolUse(taskId, 1, "ask_owner", ASKED);
    await db.database.run(
      "INSERT INTO ha_task_events (task, seq, kind, payload, created_at) VALUES (?, 2, 'question', ?, ?)",
      taskId,
      JSON.stringify({ type: "question", requestId: "unused", ...ASKED }),
      START,
    );
    return { taskId, revision, ...(await insertQuestion(taskId, revision)) };
  };

  const insertToolResult = async (taskId: string, seq: number, text: string, at = START) => {
    await db.database.run(
      "INSERT INTO ha_task_events (task, seq, kind, payload, created_at) VALUES (?, ?, 'tool_result', ?, ?)",
      taskId,
      seq,
      JSON.stringify({ type: "tool_result", toolUseId: `toolu-${seq - 1}`, text }),
      at,
    );
  };

  const insertSteer = async (taskId: string, seq: number, text: string, at = START) => {
    await db.database.run(
      "INSERT INTO ha_task_events (task, seq, kind, payload, created_at) VALUES (?, ?, 'steer', ?, ?)",
      taskId,
      seq,
      JSON.stringify({ type: "steer", text, mode: "append", result: "received" }),
      at,
    );
  };

  const insertRequest = async (taskId: string, over: { kind?: string; expiresAt?: number } = {}) => {
    const id = `req-${crypto.randomUUID()}`;
    await db.database.run(
      `INSERT INTO ha_requests
         (id, task, kind, task_revision, tool, input_redacted, action_digest, spoken_prompt, status,
          expires_at, created_at)
       VALUES (?, ?, ?, 2, 'Bash', '{"command":"bun test"}', 'digest', 'Allow this tool call?',
               'pending', ?, ?)`,
      id,
      taskId,
      over.kind ?? "approval",
      over.expiresAt ?? START + HOUR,
      START,
    );
    return id;
  };

  const row = (taskId: string) =>
    db.database.get<{
      state: string;
      revision: number;
      executor_pid: number | null;
      executor_pgid: number | null;
      executor_pid_start: string | null;
      in_flight_tool_seq: number | null;
      last_evidence_text: string | null;
      last_evidence_at: number | null;
      session_id: string | null;
    }>(
      `SELECT state, revision, executor_pid, executor_pgid, executor_pid_start, in_flight_tool_seq,
              last_evidence_text, last_evidence_at, session_id
         FROM ha_tasks WHERE id = ?`,
      taskId,
    );
  const request = (requestId: string) =>
    db.database.get<{ status: string; answered_at: number | null }>(
      "SELECT status, answered_at FROM ha_requests WHERE id = ?",
      requestId,
    );
  const events = (taskId: string) =>
    db.database.all<{ kind: string }>("SELECT kind FROM ha_task_events WHERE task = ? ORDER BY seq", taskId);
  const notifications = () =>
    db.database.all<{ task: string; kind: string; payload: string }>(
      "SELECT task, kind, payload FROM ha_notifications ORDER BY rowid",
    );

  return {
    db,
    clock,
    deps,
    handles,
    calls,
    started,
    startedKinds,
    killed,
    alive,
    startTimes,
    streams,
    insertTask,
    insertToolUse,
    insertToolResult,
    insertSteer,
    insertRequest,
    insertQuestion,
    insertAskCrash,
    row,
    request,
    events,
    notifications,
    /** The pass, with the fakes' bookkeeping settled before the summary is read. */
    recover: async (): Promise<RecoverySummary> => {
      const summary = await recoverTasks(deps);
      await settle(20);
      return summary;
    },
  };
};

type Setup = Awaited<ReturnType<typeof setup>>;

/** A snapshot of everything the pass may write, for the idempotency check. */
export const snapshot = async (s: Setup) => ({
  tasks: await s.db.database.all("SELECT * FROM ha_tasks ORDER BY id"),
  requests: await s.db.database.all("SELECT * FROM ha_requests ORDER BY id"),
  events: await s.db.database.all("SELECT * FROM ha_task_events ORDER BY task, seq"),
  notifications: await s.db.database.all("SELECT * FROM ha_notifications ORDER BY id"),
});
