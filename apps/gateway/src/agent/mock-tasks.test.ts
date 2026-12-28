// Proves the mock task API enforces request keys, revisions and approval ids the way the real task store does.
import { expect, test } from "bun:test";
import { MOCK_DIGEST, MockTaskController } from "./mock-tasks";

const started = async (controller = new MockTaskController()) => {
  const result = await controller.start({
    requestKey: "session-1:call-1",
    objective: "fix the build",
    constraints: [],
    acceptance: ["checks pass"],
  });
  if ("refused" in result) throw new Error(result.refused);
  return { controller, taskId: result.taskId };
};

test("a repeated request_key returns the first task and one active task refuses a second", async () => {
  const { controller, taskId } = await started();
  expect(
    await controller.start({
      requestKey: "session-1:call-1",
      objective: "a different wording",
      constraints: [],
      acceptance: [],
    }),
  ).toEqual({ taskId, state: "running" });

  expect(
    await controller.start({
      requestKey: "session-1:call-2",
      objective: "second task",
      constraints: [],
      acceptance: [],
    }),
  ).toEqual({ refused: `task ${taskId} is running` });
  expect(controller.view()?.taskId).toBe(taskId);
});

test("steer checks the revision, and a terminal or cancelled task takes no steer", async () => {
  const { controller, taskId } = await started();
  const view = controller.view(taskId);
  if (view === undefined) throw new Error("task missing");

  expect(await controller.steer(taskId, "use the new helper", "append", view.revision)).toBe("received");
  expect(controller.view(taskId)?.revision).toBe(view.revision + 1);
  expect(await controller.steer(taskId, "too late", "append", view.revision)).toBe("conflict");

  expect(await controller.cancel(taskId, "changed my mind")).toBe("cancel_requested");
  expect(controller.view(taskId)?.state).toBe("cancel_requested");
  expect(await controller.steer(taskId, "keep going", "interrupt", 3)).toBe("conflict");
  expect(await controller.cancel(taskId, "again")).toEqual({
    refused: `task ${taskId} is cancel_requested`,
  });
});

test("a cancel checks the revision when one is given, and moves the task when it is the current one", async () => {
  const { controller, taskId } = await started();
  const revision = controller.view(taskId)!.revision;
  // An older revision: the task is not the one the owner tapped, and nothing moved.
  expect(await controller.cancel(taskId, "changed my mind", revision - 1)).toEqual({ refused: "stale" });
  expect(controller.view(taskId)!.state).toBe("running");
  expect(controller.view(taskId)!.revision).toBe(revision);
  // The revision the owner read: the task is cancelled.
  expect(await controller.cancel(taskId, "changed my mind", revision)).toBe("cancel_requested");
  expect(controller.view(taskId)!.state).toBe("cancel_requested");
});

test("an approval needs its request id and the task revision", async () => {
  const { controller, taskId } = await started();
  const { requestId, notification } = controller.requestApproval(taskId, "Write src/main.ts?");
  expect(notification.kind).toBe("approval_needed");
  expect(controller.view(taskId)?.state).toBe("waiting_user");

  expect(await controller.answer(requestId, "allow", 1, MOCK_DIGEST, { via: "page" })).toEqual({ rejected: "stale" });
  // A digest other than the one the view showed is not what the owner answered (i42).
  expect(await controller.answer(requestId, "allow", 2, "not-the-digest", { via: "voice", heardText: "可以" })).toEqual({ rejected: "stale" });
  expect(await controller.answer(requestId, "allow", 2, MOCK_DIGEST, { via: "page" })).toBe("approved");
  expect(controller.view(taskId)?.state).toBe("running");
  expect(await controller.answer(requestId, "allow", 3, MOCK_DIGEST, { via: "page" })).toEqual({ rejected: "stale" });
  expect(await controller.answer("r-999", "allow", 3, MOCK_DIGEST, { via: "page" })).toEqual({ rejected: "unknown" });
});

test("mock events produce the notification the voice loop announces", async () => {
  const { controller, taskId } = await started();
  controller.registerArtifact(taskId, "preview", "http://127.0.0.1:3000/");
  expect(controller.artifact(taskId, "preview")).toEqual({ url: "http://127.0.0.1:3000/" });
  expect(controller.artifact(taskId, "diff")).toEqual({ rejected: "unknown_artifact" });

  const completed = controller.complete(taskId, "all checks passed");
  expect(completed.kind).toBe("completed");
  expect(completed.text).toBe(`task ${taskId} finished: all checks passed`);
  expect(controller.view(taskId)?.state).toBe("completed");

  const second = await started();
  const failed = second.controller.fail(second.taskId, "checks failed");
  expect(failed.kind).toBe("failed");
  expect(second.controller.view(second.taskId)?.state).toBe("failed");
});
