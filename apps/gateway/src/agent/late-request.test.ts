// A request that arrives after the owner's cancel (s-cap-1): the approval and question bridges
// write their row `invalidated`, answer the handle (`deny` / `choose(undefined)`), leave the task
// `cancel_requested`, and say nothing — a late request never undoes a cancel. Caller: `bun test`.
import { expect, test } from "bun:test";
import type { TaskEvent, TaskHandle } from "../executor/types";
import { createTaskRound } from "./task-round";
import { setup } from "./run-task-fixture";

/** A cancelled task with a live handle: every answer the bridge gives is recorded, nothing else. */
const cancelledTask = async () => {
  const s = await setup();
  const result = await s.controller.start({
    requestKey: "session-1:call-1", objective: "fix the failing check",
    constraints: [], acceptance: [],
  });
  if ("refused" in result) throw new Error(result.refused);
  expect(await s.controller.cancel(result.taskId, "enough")).toBe("cancel_requested");
  const answers: string[] = [];
  const handle: TaskHandle = {
    events: (async function* () {})(), sessionId: undefined,
    steer: async () => {}, cancel: async () => {},
    answer: (id, decision) => { answers.push(`answer ${id} ${decision}`); },
    choose: (id, value) => { answers.push(`choose ${id} ${value}`); return true; },
  };
  const round = createTaskRound(s.deps, {
    taskId: result.taskId, handle, model: "magpie/test", progress: () => {}, lookAtCap: async () => false,
  });
  return { s, taskId: result.taskId, handle, answers, round };
};

/** The two events that may arrive after a cancel: an approval ask, or the task's own question. */
type LateEvent = Extract<TaskEvent, { type: "approval_request" | "question" }>;
const cases: LateEvent[] = [
  { type: "approval_request", requestId: "late-approval", tool: "Bash", input: { command: "bun test" } },
  { type: "question", requestId: "late-question", question: "Which database?", options: ["SQLite"] },
];

test.each(cases)("a late $type after a cancel is invalidated, the handle answers, the cancel stands", async (event) => {
  const { s, taskId, answers, round } = await cancelledTask();
  try {
    expect(await round(event)).toEqual({ kind: "continue" });
    const answered = event.type === "approval_request"
      ? `answer ${event.requestId} deny`
      : `choose ${event.requestId} undefined`;
    expect(answers).toEqual([answered]);
    expect(await s.db.database.get("SELECT status, answered_at FROM ha_requests WHERE id = ?", event.requestId))
      .toEqual({ status: "invalidated", answered_at: s.clock.now });
    expect(await s.taskRow(taskId)).toMatchObject({ state: "cancel_requested" });
    expect(await s.controller.requests()).toEqual([]);
    expect(await s.db.database.all("SELECT * FROM ha_notifications")).toEqual([]);
  } finally { await s.db.close(); }
});
