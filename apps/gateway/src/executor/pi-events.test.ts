// s-prog-1: the live record the wire handler keeps (executor/pi-events.ts): the tool calls from
// `tool_use` to `tool_result` with a bash call's own timeout, and the last output line of a running
// tool. Records are fed straight to the handler; no child and no model run. k-ctltools-1: an editor
// dialog for a web tool is one host_call the host answers, never an approval. k-promptfail-1: a prompt
// pi refuses ends the open run as a failed result. k-promptfail-2: that refusal also wakes the
// waiter registered for the prompt's id and drops it. d-pierr-1: `tool_execution_end` keeps valid
// optional `isError` and `durationMs` on `tool_result` and omits missing or malformed values.
// Caller: `bun test`.

import { expect, test } from "bun:test";
import { createWireHandler, newPiState } from "./pi-events";
import { RUN_FEATURE_TITLE, WEB_FETCH_TITLE, WEB_SEARCH_TITLE, type Wire } from "./pi-wire";
import type { TaskEvent } from "./types";

const setup = () => {
  const state = newPiState(undefined);
  const events: TaskEvent[] = [];
  const writes: unknown[] = [];
  const clock = { now: 5_000 };
  const handle = createWireHandler(state, {
    emit: (event) => events.push(event),
    write: (line) => { writes.push(line); return "id"; },
    resumeSessionId: undefined,
    now: () => clock.now,
  });
  return { state, events, writes, clock, handle };
};

const call = (id: string, name: string, args: Record<string, unknown>): Wire => ({
  type: "message_end",
  message: { role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }], stopReason: "toolUse" },
});
const update = (id: string, text: string): Wire => ({
  type: "tool_execution_update",
  toolCallId: id,
  toolName: "bash",
  partialResult: { content: [{ type: "text", text }] },
});
const end = (id: string, text = "ok"): Wire => ({
  type: "tool_execution_end",
  toolCallId: id,
  toolName: "bash",
  result: { content: [{ type: "text", text }] },
});

test("a tool_use opens a pending call with its kind, start time and a bash timeout", () => {
  const { state, events, clock, handle } = setup();
  handle(call("a", "bash", { command: "sleep 1000", timeout: 1100 }));
  clock.now = 9_000;
  handle(call("b", "read", { path: "x.ts", timeout: 30 }));
  handle(call("c", "bash", { command: "ls" }));
  expect(state.live.tools).toEqual([
    { id: "a", kind: "bash", startedAt: 5_000, timeoutS: 1100 },
    // Only a bash call's timeout counts; another tool's argument of that name is its own business.
    { id: "b", kind: "read", startedAt: 9_000 },
    { id: "c", kind: "bash", startedAt: 9_000 },
  ]);
  expect(state.live.moves).toBe(3);
  expect(events.map((event) => event.type)).toEqual(["tool_use", "tool_use", "tool_use"]);
});

test("a bash timeout that is not a positive number is no timeout", () => {
  const { state, handle } = setup();
  for (const [index, timeout] of [0, -5, "10", null, Number.NaN].entries())
    handle(call(`t${index}`, "bash", { command: "ls", timeout }));
  expect(state.live.tools.map((tool) => tool.timeoutS)).toEqual([undefined, undefined, undefined, undefined, undefined]);
});

test("an output update keeps the last line, without ANSI codes or CR, at most 60 characters", () => {
  const { state, events, handle } = setup();
  handle(call("a", "bash", { command: "build" }));
  const before = events.length;
  handle(update("a", "\u001b[1;32mcompiling\u001b[0m\r\n\u001b[2Kstep 1 of 3\r\n\r\n"));
  expect(state.live.line).toBe("step 1 of 3");
  // A progress bar redraws with a lone CR: its last state is the line.
  handle(update("a", "downloading 10%\rdownloading 55%\rdownloading 90%"));
  expect(state.live.line).toBe("downloading 90%");
  // An OSC hyperlink is gone too.
  handle(update("a", "\u001b]8;;https://example.com\u0007link\u001b]8;;\u0007 text"));
  expect(state.live.line).toBe("link text");
  handle(update("a", `${"x".repeat(100)}\n`));
  expect(state.live.line).toBe("x".repeat(60));
  // The update is no task event: a running call stays silent to the task layer.
  expect(events).toHaveLength(before);
});

test("an update that repeats the last text, or has none, moves nothing", () => {
  const { state, handle } = setup();
  handle(call("a", "bash", { command: "build" }));
  handle(update("a", ""));
  expect(state.live.moves).toBe(1);
  handle(update("a", "tick 1\n"));
  expect(state.live.moves).toBe(2);
  handle(update("a", "tick 1\n"));
  expect(state.live.moves).toBe(2);
  handle(update("a", "tick 1\ntick 2\n"));
  expect(state.live.moves).toBe(3);
  expect(state.live.line).toBe("tick 2");
});

test("a tool_result closes its call and, with no call left, empties the line", () => {
  const { state, events, handle } = setup();
  handle(call("a", "bash", { command: "one", timeout: 100 }));
  handle(call("b", "bash", { command: "two" }));
  handle(update("a", "from a\n"));
  handle(end("b"));
  // The other call still runs: it stays pending, with its line.
  expect(state.live.tools.map((tool) => tool.id)).toEqual(["a"]);
  expect(state.live.line).toBe("from a");
  const moves = state.live.moves;
  handle(end("a", "done"));
  expect(state.live.tools).toEqual([]);
  expect(state.live.line).toBe("");
  expect(state.live.moves).toBeGreaterThan(moves);
  expect(events.filter((event) => event.type === "tool_result")).toEqual([
    { type: "tool_result", toolUseId: "b", text: "ok" },
    { type: "tool_result", toolUseId: "a", text: "done" },
  ]);
});

test("a tool_result keeps valid isError and durationMs and omits missing or malformed values (d-pierr-1)", () => {
  const { events, handle } = setup();
  // Shapes mirror node_modules/@earendil-works/pi-agent-core/dist/types.d.ts tool_execution_end.
  handle({ ...end("ok-zero", "done"), isError: false, durationMs: 0 });
  handle({ ...end("err-ms", "boom"), isError: true, durationMs: 42.5 });
  handle({ ...end("missing", "plain") });
  handle({ ...end("bad-err-1", "x"), isError: "true", durationMs: -1 });
  handle({ ...end("bad-err-2", "x"), isError: 1, durationMs: Number.NaN });
  handle({ ...end("bad-err-3", "x"), isError: null, durationMs: Number.POSITIVE_INFINITY });
  handle({ ...end("bad-err-4", "x"), isError: {}, durationMs: "42" });
  handle({ ...end("bad-dur", "x"), isError: false, durationMs: null });
  expect(events).toEqual([
    { type: "tool_result", toolUseId: "ok-zero", text: "done", isError: false, durationMs: 0 },
    { type: "tool_result", toolUseId: "err-ms", text: "boom", isError: true, durationMs: 42.5 },
    { type: "tool_result", toolUseId: "missing", text: "plain" },
    { type: "tool_result", toolUseId: "bad-err-1", text: "x" },
    { type: "tool_result", toolUseId: "bad-err-2", text: "x" },
    { type: "tool_result", toolUseId: "bad-err-3", text: "x" },
    { type: "tool_result", toolUseId: "bad-err-4", text: "x" },
    { type: "tool_result", toolUseId: "bad-dur", text: "x", isError: false },
  ]);
  for (const event of events.slice(2, 7)) {
    expect("isError" in event).toBe(false);
    expect("durationMs" in event).toBe(false);
  }
  expect("durationMs" in events[7]!).toBe(false);
});

test("the run's end empties the record of a call whose result never came (an abort)", () => {
  const { state, handle } = setup();
  handle(call("a", "bash", { command: "sleep 1000", timeout: 1100 }));
  handle(update("a", "tick\n"));
  const moves = state.live.moves;
  handle({ type: "agent_settled", aborted: true });
  expect(state.live.tools).toEqual([]);
  expect(state.live.line).toBe("");
  expect(state.live.moves).toBeGreaterThan(moves);
  // An empty record settling again moves nothing.
  const settled = state.live.moves;
  handle({ type: "agent_settled", aborted: false });
  expect(state.live.moves).toBe(settled);
});

const notify = (message: unknown): Wire => ({ type: "extension_ui_request", id: "n1", method: "notify", message });

test("a report_progress notice keeps the latest report in the live record and counts as movement (s-prog-6)", () => {
  const { state, handle } = setup();
  handle(notify(JSON.stringify({ homeagent: "progress", stage: "downloading", done: 3, total: 10 })));
  expect(state.live.report).toBe("downloading (3/10)");
  expect(state.live.moves).toBe(1);
  handle(notify(JSON.stringify({ homeagent: "progress", stage: "checking the file" })));
  expect(state.live.report).toBe("checking the file");
  expect(state.live.moves).toBe(2);
});

test("a report_finding notice emits one finding event with the text and counts as movement (k-finding-1)", () => {
  const { state, events, handle } = setup();
  handle(notify(JSON.stringify({ homeagent: "finding", text: "The book is the 2019 edition." })));
  expect(events).toEqual([{ type: "finding", text: "The book is the 2019 edition." }]);
  expect(state.live.moves).toBe(1);
  expect(state.live.report).toBeUndefined();
});

test("a notice that is not a progress report leaves the report alone", () => {
  const { state, handle } = setup();
  handle(notify("plain text"));
  handle(notify(JSON.stringify({ homeagent: "progress" })));
  expect(state.live.report).toBeUndefined();
  expect(state.live.moves).toBe(0);
});

test("an editor dialog for a web tool is one host_call the host answers, never an approval (k-ctltools-1)", () => {
  const { state, events, handle } = setup();
  handle({ type: "extension_ui_request", id: "w-1", method: "editor", title: WEB_SEARCH_TITLE, prefill: JSON.stringify({ query: "costco this week" }) });
  handle({ type: "extension_ui_request", id: "w-2", method: "editor", title: WEB_FETCH_TITLE, prefill: JSON.stringify({ url: "https://example.com" }) });
  expect(events).toEqual([
    { type: "host_call", requestId: "w-1", tool: "web_search", input: { query: "costco this week" } },
    { type: "host_call", requestId: "w-2", tool: "web_fetch", input: { url: "https://example.com" } },
  ]);
  expect(events.filter((event) => event.type === "approval_request")).toEqual([]);
  expect([...state.hostCalls]).toEqual(["w-1", "w-2"]);
});

test("a web tool's valid optional parameters ride along on its host_call, and invalid ones are dropped (k-webtools-1)", () => {
  const { events, handle } = setup();
  handle({ type: "extension_ui_request", id: "w-3", method: "editor", title: WEB_SEARCH_TITLE, prefill: JSON.stringify({ query: "q", maxResults: 3, freshness: "week", allowedDomains: ["a.example"], blockedDomains: [1], includeContent: "yes" }) });
  handle({ type: "extension_ui_request", id: "w-4", method: "editor", title: WEB_FETCH_TITLE, prefill: JSON.stringify({ url: "https://example.com", startLine: 20, maxLines: 0, includeChrome: true }) });
  expect(events).toEqual([
    { type: "host_call", requestId: "w-3", tool: "web_search", input: { query: "q", maxResults: 3, freshness: "week", allowedDomains: ["a.example"] } },
    { type: "host_call", requestId: "w-4", tool: "web_fetch", input: { url: "https://example.com", startLine: 20, includeChrome: true } },
  ]);
});

test("a run_feature dialog emits host_call with name and args, defaulting args to [], and cancels bad args (k-secret-2)", () => {
  const { state, events, writes, handle } = setup();
  handle({ type: "extension_ui_request", id: "f-1", method: "editor", title: RUN_FEATURE_TITLE, prefill: JSON.stringify({ name: "wake", args: ["a", "b"] }) });
  handle({ type: "extension_ui_request", id: "f-2", method: "editor", title: RUN_FEATURE_TITLE, prefill: JSON.stringify({ name: "status" }) });
  handle({ type: "extension_ui_request", id: "f-3", method: "editor", title: RUN_FEATURE_TITLE, prefill: JSON.stringify({ name: "bad", args: [123] }) });
  expect(events).toEqual([
    { type: "host_call", requestId: "f-1", tool: "run_feature", input: { name: "wake", args: ["a", "b"] } },
    { type: "host_call", requestId: "f-2", tool: "run_feature", input: { name: "status", args: [] } },
  ]);
  expect([...state.hostCalls]).toEqual(["f-1", "f-2"]);
  expect(writes).toEqual([{ type: "extension_ui_response", id: "f-3", cancelled: true }]);
});

const promptResponse = (success: boolean, error?: string): Wire => ({
  type: "response",
  id: "p-1",
  command: "prompt",
  success,
  ...(error === undefined ? {} : { error }),
});

test("a prompt pi refuses ends the open run with pi's own error and wakes the waiter of its id (k-promptfail-1, k-promptfail-2)", () => {
  const { state, events, handle } = setup();
  state.runOpen = true;
  let woken = 0;
  state.notifyResult = () => { woken += 1; };
  let answered = 0;
  state.waiting.set("p-1", () => { answered += 1; });
  handle(promptResponse(false, "Credential store read failed for magpie: EPERM"));
  expect(events).toEqual([
    { type: "result", ok: false, text: "Credential store read failed for magpie: EPERM", costUsd: 0 },
  ]);
  expect(state.resultCount).toBe(1);
  expect(state.runOpen).toBe(false);
  expect(woken).toBe(1);
  expect(state.notifyResult).toBeUndefined();
  // The refusal's own response wakes the caller waiting on that command id, once, and leaves nothing.
  expect(answered).toBe(1);
  expect(state.waiting.has("p-1")).toBe(false);
});

test("a refused prompt with no run open emits nothing (k-promptfail-1)", () => {
  const { state, events, handle } = setup();
  state.runOpen = false;
  handle(promptResponse(false, "Credential store read failed for magpie: EPERM"));
  expect(events).toEqual([]);
  expect(state.resultCount).toBe(0);
});

test("a prompt response that succeeded leaves the run open and emits nothing (k-promptfail-1)", () => {
  const { state, events, handle } = setup();
  state.runOpen = true;
  handle(promptResponse(true));
  expect(events).toEqual([]);
  expect(state.runOpen).toBe(true);
});
