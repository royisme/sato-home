// A committed answer survives a failed ACK and is confirmed only by its own executor result (evo-0b).
import { expect, test } from "bun:test";
import { createNotifier } from "../reach/notify";
import { deliverAnswer } from "./question-delivery";
import { Questions } from "./questions";
import { ASKED, setup } from "./recover-fixture";
import { createTaskRound } from "./task-round";

const asking = async () => {
  const s = await setup();
  const taskId = await s.insertTask({ state: "running", session_id: "session-1" });
  const quiet = { start: "23:00", end: "08:00", timeZone: "UTC" };
  const options = { database: s.db.database, now: s.deps.now, quiet, handles: s.handles };
  const notifier = createNotifier(options);
  const questions = new Questions({ ...options, notifier });
  const handle = {
    sessionId: "session-1", events: (async function* () {})(), steer: async () => {}, cancel: async () => {},
    answer: () => {}, choose: () => { s.calls.push("choose"); return true; },
  };
  s.handles.set(taskId, handle);
  const round = createTaskRound({ ...s.deps, questions }, {
    taskId, handle, model: undefined, progress: () => {}, lookAtCap: async () => false,
  });
  await round({ type: "tool_use", tool: "ask_owner", id: "ask", input: ASKED });
  await round({ type: "tool_use", tool: "read", id: "read", input: {} });
  await round({ type: "question", requestId: "q", ...ASKED });
  const delivery = () => s.db.database.get("SELECT ask_call_id, ask_use_seq, ask_delivery FROM ha_requests WHERE id = 'q'");
  return { ...s, taskId, questions, round, notifier, handle, options, delivery };
};

test("a failed ACK does not lose the answer and only its matching result confirms delivery", async () => {
  const s = await asking();
  s.notifier.acknowledgeQuestion = async () => { throw new Error("ACK failed"); };
  expect(await s.questions.answerText(s.taskId, "Upload", "voice")).toBe("answered");
  await deliverAnswer(s.options, s.taskId, "q", "Upload");
  expect(s.calls).toEqual(["choose"]);
  await s.round({ type: "tool_result", toolUseId: "read", text: "done" });
  expect(await s.delivery()).toEqual({ ask_call_id: "ask", ask_use_seq: 1, ask_delivery: "sending" });
  expect((await s.row(s.taskId))?.in_flight_tool_seq).toBe(1);
  await s.round({ type: "tool_result", toolUseId: "ask", text: "The owner chose: Upload" });
  expect(await s.delivery()).toMatchObject({ ask_delivery: "recorded" });
  expect((await s.row(s.taskId))?.in_flight_tool_seq).toBeNull();
  await s.db.close();
});

test.each(["missing", "refused"])("a %s executor leaves delivery uncertain and parks this revision", async (mode) => {
  const s = await asking();
  if (mode === "missing") s.handles.delete(s.taskId);
  else s.handle.choose = () => false;
  const card = (await s.questions.pending())[0]!;
  expect(await s.questions.answer("q", "Wait", card.revision, card.digest, "telegram")).toBe("answered");
  expect(await s.delivery()).toMatchObject({ ask_delivery: "uncertain" });
  expect(await s.row(s.taskId)).toMatchObject({ state: "needs_attention" });
  expect(await s.questions.pending()).toEqual([]);
  await s.db.close();
});

test("a cancel during ACK abandons delivery before the executor is called", async () => {
  const s = await asking();
  s.notifier.acknowledgeQuestion = async () => {
    await s.deps.controller.cancel(s.taskId, "stop");
  };
  await s.questions.answerText(s.taskId, "Wait", "voice");
  expect(await s.delivery()).toMatchObject({ ask_delivery: "abandoned" });
  expect(s.calls).toEqual([]);
  expect(await s.row(s.taskId)).toMatchObject({ state: "cancel_requested" });
  await s.db.close();
});
