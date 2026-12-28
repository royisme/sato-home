// Purpose: proves the question and task-stream routes (k-guardrails-1) as a black box: a pending question's status
// (404 for an unknown id), an answer by option index that refuses a malformed body, an index outside the options and
// a second answer deterministically, and the read-only tool stream of the seeded task with no-store (404 unknown).
// The gateway runs as a child process (harness.ts); this file imports nothing from src/.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { type Harness, startSandbox } from "./harness";

let sandbox: Harness;
beforeAll(async () => {
  sandbox = await startSandbox();
});
afterAll(async () => {
  await sandbox.close();
});

/** The question's revision and digest as the page reads them, from the attention payload. */
const questionKey = async (): Promise<{ id: string; revision: number; digest: string }> => {
  const body = (await (await sandbox.call("GET", "/api/conversations/attention")).json()) as {
    requests: { id: string; revision: number; digest: string }[];
  };
  const found = body.requests.find((one) => one.id === sandbox.questionId);
  if (found === undefined) throw new Error("the seeded question is not pending");
  return { id: found.id, revision: found.revision, digest: found.digest };
};

const answer = (body: unknown) => sandbox.call("POST", "/api/questions/answer", { body });

test("GET /api/questions/:id reads the pending question; an unknown id is a 404", async () => {
  const response = await sandbox.call("GET", `/api/questions/${sandbox.questionId}`);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toMatchObject({ id: sandbox.questionId, status: "pending", revision: expect.any(Number) });
  const unknown = await sandbox.call("GET", "/api/questions/no-such-question");
  expect(unknown.status).toBe(404);
  expect(await unknown.json()).toMatchObject({ code: "unknown_question" });
});

test("an answer by index is claimed once: malformed 400, outside the options 422, valid 200, again 409", async () => {
  const key = await questionKey();
  const malformed = await answer({ ...key, optionIndex: 0 });
  expect(malformed.status).toBe(400);
  expect(await malformed.json()).toMatchObject({ code: "invalid_body" });

  const outside = await answer({ ...key, schema: "choice.v1", optionIndex: 9 });
  expect(outside.status).toBe(422);
  expect(await outside.json()).toMatchObject({ code: "invalid_value" });

  const stale = await answer({ ...key, revision: key.revision + 1, schema: "choice.v1", optionIndex: 0 });
  expect(stale.status).toBe(409);

  const valid = await answer({ ...key, schema: "choice.v1", optionIndex: 1 });
  expect(valid.status).toBe(200);
  expect(await valid.json()).toMatchObject({ id: sandbox.questionId, status: "answered" });

  const again = await answer({ ...key, schema: "choice.v1", optionIndex: 0 });
  expect(again.status).toBe(409);
  expect(await again.json()).toMatchObject({ code: "already_answered" });

  const unknown = await answer({ ...key, id: "no-such-question", schema: "choice.v1", optionIndex: 0 });
  expect(unknown.status).toBe(404);
  expect((await sandbox.call("GET", `/api/questions/${sandbox.questionId}`)).status).toBe(200);
});

test("GET /api/tasks/:id/stream answers the seeded task's tool stream, uncacheable; an unknown task is a 404", async () => {
  const response = await sandbox.call("GET", `/api/tasks/${encodeURIComponent(sandbox.taskId)}/stream`);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const body = (await response.json()) as { taskId: string; state: string; executor: string; items: { id: string; kind: string; status: string }[] };
  expect(body.taskId).toBe(sandbox.taskId);
  expect(typeof body.state).toBe("string");
  expect(body.items.filter((item) => item.kind === "tool").map((item) => [item.id, item.status])).toEqual([
    ["call-1", "done"],
    ["call-2", "running"],
  ]);
  const unknown = await sandbox.call("GET", "/api/tasks/no-such-task/stream");
  expect(unknown.status).toBe(404);
  expect(unknown.headers.get("cache-control")).toBe("no-store");
  expect((await sandbox.call("POST", `/api/tasks/${encodeURIComponent(sandbox.taskId)}/stream`)).status).toBe(405);
});
