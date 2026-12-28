// k-execstream-1: the tool stream projection normalizes pi, Claude Code and ACP events from `ha_task_events`
// into ordered ToolStreamItems: pairing by tool id with isError and durationMs, open calls as running,
// waiting or error, host calls, approvals and questions, findings and results, secret scrubbing with
// ordinary text kept, the summary cap, malformed rows, and the database read. Caller: `bun test`.

import { expect, test } from "bun:test";
import { SqliteTaskController } from "../agent/tasks";
import { openDb } from "../db/open";
import { acpTaskEvent } from "./acp";
import { projectTaskStream, readTaskStream, SUMMARY_CAP, summaryOf, type StoredEvent, type StreamTask } from "./stream-items";
import type { TaskEvent } from "./types";

const T0 = Date.parse("2026-12-26T12:00:00Z");
const RUNNING: StreamTask = { id: "t-1", state: "running", executor: "pi", openRequests: [] };

/** Rows as `SqliteTaskController.record` writes them: the event as JSON, one second apart. */
const rows = (events: TaskEvent[]): StoredEvent[] =>
  events.map((event, index) => ({ seq: index + 2, kind: event.type, payload: JSON.stringify(event), created_at: T0 + index * 1000 }));

test("pi: a tool_use pairs with its tool_result and carries the executor's isError and durationMs", () => {
  const items = projectTaskStream(RUNNING, rows([
    { type: "tool_use", id: "c-1", tool: "bash", input: { command: "bun test" } },
    { type: "tool_result", toolUseId: "c-1", text: "ok", isError: false, durationMs: 120 },
    { type: "tool_use", id: "c-2", tool: "read", input: { path: "src/a.ts" } },
    { type: "tool_result", toolUseId: "c-2", text: "missing", isError: true, durationMs: 7 },
  ]));
  expect(items).toEqual([
    { id: "c-1", seq: 2, time: T0, executor: "pi", kind: "tool", tool: "bash", summary: "bun test", isError: false, durationMs: 120, status: "done" },
    { id: "c-2", seq: 4, time: T0 + 2000, executor: "pi", kind: "tool", tool: "read", summary: "src/a.ts", isError: true, durationMs: 7, status: "error" },
  ]);
});

test("Claude Code: a result without isError or durationMs is done, timed by its two rows", () => {
  const [item] = projectTaskStream({ ...RUNNING, executor: "claude" }, rows([
    { type: "tool_use", id: "toolu_1", tool: "Grep", input: { pattern: "TODO" } },
    { type: "tool_result", toolUseId: "toolu_1", text: "3 matches" },
  ]));
  expect(item).toEqual({ id: "toolu_1", seq: 2, time: T0, executor: "claude", kind: "tool", tool: "Grep", summary: "TODO", durationMs: 1000, status: "done" });
});

test("ACP: a guest's tool_call and its failed update become the same pair; a progress update is no event", () => {
  const start = acpTaskEvent({ sessionUpdate: "tool_call", toolCallId: "acp-1", title: "Run tests", kind: "execute", rawInput: { command: "npm test" } });
  const busy = acpTaskEvent({ sessionUpdate: "tool_call_update", toolCallId: "acp-1", status: "in_progress" });
  const end = acpTaskEvent({ sessionUpdate: "tool_call_update", toolCallId: "acp-1", status: "failed", title: "Run tests" });
  expect(busy).toBeUndefined();
  expect(acpTaskEvent({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } })).toBeUndefined();
  const items = projectTaskStream({ ...RUNNING, executor: "acp" }, rows([start!, end!]));
  expect(items).toEqual([
    { id: "acp-1", seq: 2, time: T0, executor: "acp", kind: "tool", tool: "execute", summary: "npm test", isError: true, durationMs: 1000, status: "error" },
  ]);
});

test("an open call is running while the task runs, waiting on an open request, and error once the task ended", () => {
  const open = rows([{ type: "tool_use", id: "c-1", tool: "bash", input: { command: "sleep 100" } }]);
  expect(projectTaskStream(RUNNING, open)[0]?.status).toBe("running");
  expect(projectTaskStream({ ...RUNNING, state: "waiting_user", openRequests: ["req-1"] }, open)[0]?.status).toBe("waiting");
  expect(projectTaskStream({ ...RUNNING, state: "failed" }, open)[0]?.status).toBe("error");
});

test("host calls end at the next tool_result; approvals, questions, findings and results are items in seq order", () => {
  const items = projectTaskStream({ ...RUNNING, openRequests: ["q-1"] }, rows([
    { type: "tool_use", id: "c-1", tool: "web_search", input: { query: "weather" } },
    { type: "host_call", requestId: "h-1", tool: "web_search", input: { query: "weather" } },
    { type: "tool_result", toolUseId: "c-1", text: "sunny" },
    { type: "approval_request", requestId: "req-1", tool: "bash", input: { command: "rm -rf build" } },
    { type: "question", requestId: "q-1", question: "Which database?", options: ["SQLite"] },
    { type: "finding", text: "the cache is cold" },
    { type: "progress", text: "thinking" },
    { type: "result", ok: false, text: "tests failed", costUsd: 0 },
  ]));
  expect(items.map(({ kind, tool, status, summary }) => ({ kind, tool, status, summary }))).toEqual([
    { kind: "tool", tool: "web_search", status: "done", summary: "weather" },
    { kind: "host_call", tool: "web_search", status: "done", summary: "weather" },
    { kind: "approval", tool: "bash", status: "done", summary: "rm -rf build" },
    { kind: "approval", tool: "question", status: "waiting", summary: "Which database?" },
    { kind: "finding", tool: undefined, status: "done", summary: "the cache is cold" },
    { kind: "result", tool: undefined, status: "error", summary: "tests failed" },
  ]);
  expect(items.at(-1)?.isError).toBe(true);
});

test("secrets leave every summary; ordinary text comes back unchanged", () => {
  const env = ["env-value-0123456789abcdefgh"];
  const leaked = projectTaskStream(RUNNING, rows([
    { type: "tool_use", id: "c-1", tool: "bash", input: { command: "curl -H 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123' x" } },
    { type: "tool_use", id: "c-2", tool: "bash", input: { command: "echo env-value-0123456789abcdefgh sk-live1234567890" } },
  ]), env);
  for (const item of leaked) {
    expect(item.summary).toContain("[secret]");
    expect(item.summary).not.toContain("abcdefghijklmnopqrstuvwxyz0123");
    expect(item.summary).not.toContain("env-value-0123456789abcdefgh");
    expect(item.summary).not.toContain("sk-live1234567890");
  }
  for (const ordinary of ["下载小说 第3章", "https://example.com/a?b=1", "notes/2026-12-26.md", "const x = 42;"]) {
    expect(summaryOf(ordinary, env)).toBe(ordinary);
  }
});

test("a long summary is folded to one line and cut at the cap with an ellipsis", () => {
  const summary = summaryOf(`line one\nline two ${"x".repeat(400)}`, []);
  expect(summary.length).toBe(SUMMARY_CAP);
  expect(summary.startsWith("line one line two ")).toBe(true);
  expect(summary.endsWith("…")).toBe(true);
});

test("a malformed row is left out and the rest stands", () => {
  const good = rows([{ type: "tool_use", id: "c-1", tool: "bash", input: { command: "ls" } }]);
  const items = projectTaskStream(RUNNING, [{ seq: 1, kind: "tool_use", payload: "{not json", created_at: T0 }, ...good]);
  expect(items.map((item) => item.id)).toEqual(["c-1"]);
});

test("readTaskStream: unknown task is undefined; a live task gives its items and its newest open call", async () => {
  const db = await openDb(":memory:");
  const clock = { now: T0 };
  const controller = new SqliteTaskController({
    database: db.database, root: "/tmp", now: () => clock.now, launch: async () => {}, handles: new Map(),
  });
  expect(await readTaskStream(db.database, "nope")).toBeUndefined();
  const started = await controller.start({ requestKey: "s:1", objective: "fix it", constraints: [], acceptance: [] });
  if ("refused" in started) throw new Error(started.refused);
  await controller.record(started.taskId, { type: "init", sessionId: "session-1" });
  await controller.record(started.taskId, { type: "tool_use", id: "c-1", tool: "bash", input: { command: "bun test" } });
  clock.now += 90_000;
  const stream = await readTaskStream(db.database, started.taskId, { now: () => clock.now });
  expect(stream?.task).toMatchObject({ id: started.taskId, state: "running", openRequests: [] });
  expect(stream?.items.map(({ id, status }) => ({ id, status }))).toEqual([{ id: "c-1", status: "running" }]);
  expect(stream?.pendingTool).toEqual({ toolUseId: "c-1", tool: "bash", startedAt: T0, elapsedMs: 90_000 });
  await controller.record(started.taskId, { type: "result", ok: false, text: "stopped", costUsd: 0 });
  const ended = await readTaskStream(db.database, started.taskId, { now: () => clock.now });
  expect(ended?.pendingTool).toBeUndefined();
  expect(ended?.items[0]?.status).toBe("error");
});
