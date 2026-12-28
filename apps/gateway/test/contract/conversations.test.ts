// Purpose: proves the page's conversation routes (k-guardrails-1) as a black box: the list, a space's create (201,
// 400 for a name the rule breaks, 409 for a name in use) and rename, a lines read with no-store and its bound checks,
// a real SSE stream that delivers a line and closes cleanly on a client abort, and the attention payload.
// The gateway runs as a child process (harness.ts); this file imports nothing from src/.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { type Harness, startSandbox } from "./harness";

type Summary = { conv: string; name: string; lastSeq: number; members: string[] };

let sandbox: Harness;
beforeAll(async () => {
  sandbox = await startSandbox();
});
afterAll(async () => {
  await sandbox.close();
});

const list = async (): Promise<Summary[]> => {
  const response = await sandbox.call("GET", "/api/conversations");
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const body = (await response.json()) as { conversations: Summary[] };
  return body.conversations;
};

test("GET /api/conversations lists the threads as an array of summaries", async () => {
  const conversations = await list();
  expect(Array.isArray(conversations)).toBe(true);
  for (const one of conversations) expect(Object.keys(one)).toEqual(expect.arrayContaining(["conv", "name", "lastSeq", "members"]));
});

test("a space is created once: 201 with its key, 409 for the same name, 400 for a name the rule breaks", async () => {
  const created = await sandbox.call("POST", "/api/conversations/spaces", { body: { name: "space-a" } });
  expect(created.status).toBe(201);
  const { conv } = (await created.json()) as { conv: string };
  expect(conv.startsWith("thread:")).toBe(true);
  expect((await list()).find((one) => one.conv === conv)?.name).toBe("space-a");

  expect((await sandbox.call("POST", "/api/conversations/spaces", { body: { name: "space-a" } })).status).toBe(409);
  for (const name of ["", "a/b", ".hidden"]) {
    expect([name, (await sandbox.call("POST", "/api/conversations/spaces", { body: { name } })).status]).toEqual([name, 400]);
  }
  expect((await sandbox.call("POST", "/api/conversations/spaces", { body: { title: "space-b" } })).status).toBe(400);
  const notJson = await sandbox.call("POST", "/api/conversations/spaces", { headers: { "content-type": "application/json" } });
  expect(notJson.status).toBe(400);
});

test("a rename keeps the space's key and the list shows the new name; a name in use is a 409", async () => {
  const { conv } = (await (await sandbox.call("POST", "/api/conversations/spaces", { body: { name: "space-r" } })).json()) as { conv: string };
  await sandbox.call("POST", "/api/conversations/spaces", { body: { name: "space-taken" } });
  const renamed = await sandbox.call("POST", "/api/conversations/spaces/rename", { body: { conv, name: "space-r2" } });
  expect(renamed.status).toBe(200);
  expect(await renamed.json()).toEqual({ conv, name: "space-r2" });
  expect((await list()).find((one) => one.conv === conv)?.name).toBe("space-r2");
  expect((await sandbox.call("POST", "/api/conversations/spaces/rename", { body: { conv, name: "space-taken" } })).status).toBe(409);
  expect((await sandbox.call("POST", "/api/conversations/spaces/rename", { body: { conv: "thread:none", name: "x" } })).status).toBe(400);
});

test("a lines read is uncacheable and paginated; a bad bound is a 400 and an unknown conversation a 404", async () => {
  const response = await sandbox.call("GET", "/api/conversations/lines?conv=chat");
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const page = (await response.json()) as { lines: { seq: number; text: string }[]; older: boolean; newer: boolean };
  expect(typeof page.older).toBe("boolean");
  expect(typeof page.newer).toBe("boolean");
  expect(page.lines.map((line) => line.text)).toContain("sandbox line");
  const seq = page.lines.at(-1)?.seq ?? 0;
  const after = (await (await sandbox.call("GET", `/api/conversations/lines?conv=chat&after=${seq}`)).json()) as { lines: unknown[] };
  expect(after.lines).toEqual([]);
  expect((await sandbox.call("GET", "/api/conversations/lines?conv=chat&before=x")).status).toBe(400);
  expect((await sandbox.call("GET", "/api/conversations/lines?conv=telegram")).status).toBe(404);
});

test("the stream is real SSE: it delivers the line after its position and a client abort leaves the server serving", async () => {
  const stream = await sandbox.sse("/api/conversations/stream?conv=chat&after=0");
  expect(stream.response.status).toBe(200);
  expect(stream.response.headers.get("content-type")).toBe("text/event-stream");
  expect(stream.response.headers.get("cache-control")).toBe("no-store");
  const line = await stream.next("line");
  expect((JSON.parse(line.data) as { text: string }).text).toBe("sandbox line");
  await stream.abort();
  expect((await sandbox.call("GET", "/api/conversations")).status).toBe(200);
  expect((await sandbox.call("GET", "/api/conversations/stream?conv=page")).status).toBe(404);
});

test("the attention payload lists the pending question with its choice schema, options, revision and digest", async () => {
  const response = await sandbox.call("GET", "/api/conversations/attention");
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const body = (await response.json()) as { requests: Record<string, unknown>[]; tasks: unknown[] };
  expect(Array.isArray(body.tasks)).toBe(true);
  const question = body.requests.find((one) => one.id === sandbox.questionId);
  expect(question).toMatchObject({ task: sandbox.taskId, kind: "question", schema: "choice.v1", options: ["first", "second"] });
  expect(typeof question?.revision).toBe("number");
  expect(typeof question?.digest).toBe("string");
});
