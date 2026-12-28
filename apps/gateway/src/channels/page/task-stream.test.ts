// k-execstream-1: `GET /api/tasks/:id/stream` answers a task's tool stream with no secret in it, 404 for an
// unknown task, no-store on every answer, refuses a write, and sits behind the same token and Origin checks as
// the conversations routes. A real in-memory database and task controller; no model, no network beyond loopback.
// Caller: `bun test`.

import { expect, test } from "bun:test";
import { SqliteTaskController } from "../../agent/tasks";
import { openDb } from "../../db/open";
import { startGateway, tokenInPage, type GatewayState } from "./gateway";
import { handleTaskStreamRequest, type TaskStreamDoor } from "./task-stream";

const T0 = Date.parse("2026-12-26T12:00:00Z");
const BASE = "http://127.0.0.1:3000";
const SECRET = "env-value-0123456789abcdefgh";
const EMPTY_STATE: GatewayState = {
  voice: "IDLE", tasks: [], requests: [], notifications: [],
  oralApproval: null, history: { day: "2026-12-26", timeZone: "UTC", approvals: [], tasks: [] }, notes: null,
};

const rig = async () => {
  const db = await openDb(":memory:");
  const clock = { now: T0 };
  const controller = new SqliteTaskController({
    database: db.database, root: "/tmp", now: () => clock.now, launch: async () => {}, handles: new Map(),
  });
  const started = await controller.start({ requestKey: "s:1", objective: "build it", constraints: [], acceptance: [] });
  if ("refused" in started) throw new Error(started.refused);
  const taskId = started.taskId;
  await controller.record(taskId, { type: "init", sessionId: "session-1" });
  await controller.record(taskId, { type: "tool_use", id: "c-1", tool: "bash", input: { command: `deploy --key ${SECRET}` } });
  await controller.record(taskId, { type: "tool_result", toolUseId: "c-1", text: "ok", isError: false, durationMs: 40 });
  await controller.record(taskId, { type: "tool_use", id: "c-2", tool: "bash", input: { command: "make" } });
  clock.now += 30_000;
  const door: TaskStreamDoor = { database: db.database, envValues: () => [SECRET], now: () => clock.now };
  return { taskId, door };
};

test("200: the stream's shape, scrubbed, uncacheable; 404 for an unknown task; 405 for a write", async () => {
  const { taskId, door } = await rig();
  const url = new URL(`${BASE}/api/tasks/${taskId}/stream`);
  const response = await handleTaskStreamRequest(new Request(url), url, door);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const raw = await response.text();
  expect(raw).not.toContain(SECRET);
  expect(JSON.parse(raw)).toEqual({
    taskId,
    state: "running",
    executor: "pi",
    items: [
      { id: "c-1", seq: expect.any(Number), time: T0, executor: "pi", kind: "tool", tool: "bash", summary: "deploy --key [secret]", isError: false, durationMs: 40, status: "done" },
      { id: "c-2", seq: expect.any(Number), time: T0, executor: "pi", kind: "tool", tool: "bash", summary: "make", status: "running" },
    ],
    pendingTool: { toolUseId: "c-2", tool: "bash", startedAt: T0, elapsedMs: 30_000 },
  });

  const unknown = new URL(`${BASE}/api/tasks/nope/stream`);
  const missing = await handleTaskStreamRequest(new Request(unknown), unknown, door);
  expect(missing.status).toBe(404);
  expect(missing.headers.get("cache-control")).toBe("no-store");
  expect((await handleTaskStreamRequest(new Request(url, { method: "POST" }), url, door)).status).toBe(405);
  const other = new URL(`${BASE}/api/tasks/${taskId}`);
  expect((await handleTaskStreamRequest(new Request(other), other, door)).status).toBe(404);
});

test("auth parity: no token or a foreign Origin is refused, as for /api/conversations; the page's token reads", async () => {
  const { taskId, door } = await rig();
  const gateway = startGateway({
    port: 0, taskStream: door,
    createTurn: () => { throw new Error("HTTP must not create a Turn"); },
    state: async () => EMPTY_STATE, onClientState() {}, onNotificationAck() {},
  });
  try {
    const base = `http://127.0.0.1:${gateway.port}`;
    const token = tokenInPage(await (await fetch(`${base}/`)).text())!;
    const path = `/api/tasks/${taskId}/stream`;
    for (const route of [path, "/api/conversations"]) {
      expect((await fetch(`${base}${route}`)).status).toBe(403);
      expect((await fetch(`${base}${route}?token=${token}`, { headers: { origin: "http://evil.example" } })).status).toBe(403);
    }
    const read = await fetch(`${base}${path}?token=${token}`, { headers: { origin: base } });
    expect(read.status).toBe(200);
    expect(await read.text()).not.toContain(SECRET);
  } finally {
    await gateway.stop();
  }
});
