// The answer's audit columns (i79) and the mandatory digest (i42): what `answer` writes on the
// row, and what a wrong digest leaves behind. Against a real `openDb` in a temp dir, in the
// fixture style of approval-flow.test.ts. Caller: `bun test`. No executor, no network.

import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TaskHandle } from "../executor/types";
import { openDb } from "../db/open";
import type { QuietHours } from "../reach/quiet";
import { Approvals } from "./approvals";
import { SqliteTaskController } from "./tasks";

const ROOT = "/tmp";
const QUIET: QuietHours = { start: "23:00", end: "08:00", timeZone: "America/Toronto" };

/** 2026-11-05 19:00Z is 14:00 in Toronto: outside quiet hours. */
const START = Date.parse("2026-11-05T19:00:00Z");

const setup = async () => {
  const directory = mkdtempSync(join(tmpdir(), "ha-answer-audit-"));
  const db = await openDb(join(directory, "homeagent.sqlite"));
  const clock = { now: START };
  const handles = new Map<string, TaskHandle>();
  const calls: string[] = [];
  const handle: TaskHandle = {
    events: (async function* () {})(),
    steer: async () => {},
    cancel: async () => {},
    answer: (requestId, decision) => {
      calls.push(`answer ${requestId} ${decision}`);
    },
    sessionId: undefined,
  };
  const controller = new SqliteTaskController({
    database: db.database,
    root: ROOT,
    now: () => clock.now,
    launch: async () => {},
    handles,
  });
  const approvals = new Approvals({ database: db.database, now: () => clock.now, quiet: QUIET, approvalMinutes: 120 });

  /** A task the executor parked on one approval: `waiting_user`, its handle registered. */
  const waitingTask = async () => {
    const result = await controller.start({
      requestKey: "session-1:call-1",
      objective: "fix the failing check",
      constraints: [],
      acceptance: [],
    });
    if ("refused" in result) throw new Error(result.refused);
    await controller.record(result.taskId, { type: "init", sessionId: "session-1" });
    handles.set(result.taskId, handle);
    const event = { type: "approval_request" as const, requestId: "req-1", tool: "Bash", input: { command: "bun test" } };
    await controller.record(result.taskId, event);
    await approvals.register(result.taskId, event, { handle });
    return result.taskId;
  };

  const requestRow = () =>
    db.database.get<{
      status: string;
      task_revision: number;
      action_digest: string;
      answered_at: number | null;
      answered_via: string | null;
      heard_text: string | null;
    }>("SELECT * FROM ha_requests WHERE id = ?", "req-1");

  const close = async () => {
    await db.close();
    rmSync(directory, { recursive: true, force: true });
  };
  return { clock, controller, calls, waitingTask, requestRow, close };
};

test("a page allow records answered_via page and no heard text", async () => {
  const s = await setup();
  try {
    await s.waitingTask();
    const row = await s.requestRow();
    if (row === undefined) throw new Error("request row missing");

    expect(await s.controller.answer("req-1", "allow", row.task_revision, row.action_digest, { via: "page" })).toBe("approved");
    expect(await s.requestRow()).toMatchObject({
      status: "approved",
      answered_via: "page",
      heard_text: null,
    });
    expect(s.calls).toEqual(["answer req-1 allow"]);
  } finally {
    await s.close();
  }
});

test("a spoken deny records answered_via voice and the words the host heard", async () => {
  const s = await setup();
  try {
    await s.waitingTask();
    const row = await s.requestRow();
    if (row === undefined) throw new Error("request row missing");

    expect(await s.controller.answer("req-1", "deny", row.task_revision, row.action_digest, { via: "voice", heardText: "可以" })).toBe("denied");
    expect(await s.requestRow()).toMatchObject({
      status: "denied",
      answered_via: "voice",
      heard_text: "可以",
    });
    expect(s.calls).toEqual(["answer req-1 deny"]);
  } finally {
    await s.close();
  }
});

test("a digest other than the one shown answers nothing and writes nothing", async () => {
  const s = await setup();
  try {
    await s.waitingTask();
    const row = await s.requestRow();
    if (row === undefined) throw new Error("request row missing");

    expect(await s.controller.answer("req-1", "allow", row.task_revision, "0".repeat(64), { via: "page" })).toEqual({
      rejected: "stale",
    });
    expect(await s.requestRow()).toMatchObject({
      status: "pending",
      answered_at: null,
      answered_via: null,
    });
    expect(s.calls).toEqual([]);
  } finally {
    await s.close();
  }
});
