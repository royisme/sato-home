// k-execstream-1: the pending-tool probe names the newest call the event log shows open, and only once it
// has been open for the threshold; closed calls and calls under the threshold name nothing. Caller: `bun test`.

import { expect, test } from "bun:test";
import { inspectPendingTool } from "./stall-probe";
import type { StoredEvent } from "./stream-items";
import type { TaskEvent } from "./types";

const T0 = Date.parse("2026-12-26T12:00:00Z");
const MINUTE = 60_000;

const at = (minute: number, event: TaskEvent, seq: number): StoredEvent =>
  ({ seq, kind: event.type, payload: JSON.stringify(event), created_at: T0 + minute * MINUTE });

test("no open call, or every call closed: nothing to name", () => {
  expect(inspectPendingTool([], T0, 0)).toBeUndefined();
  const closed = [
    at(0, { type: "tool_use", id: "c-1", tool: "bash", input: {} }, 2),
    at(1, { type: "tool_result", toolUseId: "c-1", text: "" }, 3),
  ];
  expect(inspectPendingTool(closed, T0 + 60 * MINUTE, 0)).toBeUndefined();
});

test("an open call under the threshold names nothing; past it, the call and its elapsed time", () => {
  const open = [at(0, { type: "tool_use", id: "c-1", tool: "bash", input: { command: "make" } }, 2)];
  expect(inspectPendingTool(open, T0 + 10 * MINUTE, 15 * MINUTE)).toBeUndefined();
  expect(inspectPendingTool(open, T0 + 20 * MINUTE, 15 * MINUTE)).toEqual({
    toolUseId: "c-1", tool: "bash", startedAt: T0, elapsedMs: 20 * MINUTE,
  });
});

test("the newest open call wins, a closed one is skipped, and an open host call counts", () => {
  const events = [
    at(0, { type: "tool_use", id: "c-1", tool: "bash", input: {} }, 2),
    at(1, { type: "tool_use", id: "c-2", tool: "read", input: {} }, 3),
    at(2, { type: "tool_result", toolUseId: "c-2", text: "" }, 4),
  ];
  expect(inspectPendingTool(events, T0 + 30 * MINUTE, 0)?.toolUseId).toBe("c-1");
  const host = [...events, at(3, { type: "host_call", requestId: "h-1", tool: "web_fetch", input: { url: "https://example.com" } }, 5)];
  expect(inspectPendingTool(host, T0 + 30 * MINUTE, 0)).toEqual({ toolUseId: "h-1", tool: "web_fetch", startedAt: T0 + 3 * MINUTE, elapsedMs: 27 * MINUTE });
});
