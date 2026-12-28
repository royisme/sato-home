// Purpose: a brain turn's tool trace (k-turntrace-1) is written as scrubbed, capped JSONL under turns/<safeConv>/, only when it has calls, and a failure never throws (E3).
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent } from "@earendil-works/pi-agent-core";
import {
  createTraceCollector, parseTraceLine, recoveredToolsOf, safeConvDir, scopeOfTraceDir,
  TRACE_ARGS_CAP, TRACE_RESULT_CAP, writeTurnTrace, type TraceRecord,
} from "./turn-trace";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const home = () => { const dir = mkdtempSync(join(tmpdir(), "k-turntrace-1-")); dirs.push(dir); return dir; };

const record = (tool: string, isError: boolean, extra: Partial<TraceRecord> = {}): TraceRecord =>
  ({ round: 1, callId: `c-${tool}`, tool, args: "{}", result: "ok", resultChars: 2, isError, durationMs: 3, ...extra });

test("safeConvDir has no separator or traversal, and scopeOfTraceDir maps it back to a search scope", () => {
  expect(safeConvDir("thread:id:4")).toBe("thread_id_4");
  expect(safeConvDir("telegram")).toBe("telegram");
  expect(safeConvDir("self")).toBe("self");
  expect(safeConvDir("../x/y")).toBe("___x_y");
  expect(["telegram", "page", "device", "chat"].map(scopeOfTraceDir)).toEqual(["owner", "owner", "owner", "owner"]);
  expect(scopeOfTraceDir("self")).toBe("self");
  expect(scopeOfTraceDir("thread_id_12")).toBe("thread:id:12");
  expect(scopeOfTraceDir("other")).toBeUndefined();
});

test("the collector pairs start and end events with their round, caps args and result and keeps the result's length", () => {
  let clock = 100;
  const collector = createTraceCollector(() => clock);
  const long = "r".repeat(TRACE_RESULT_CAP + 50);
  collector.observe({ type: "tool_execution_start", toolCallId: "a", toolName: "bash", args: { cmd: "x".repeat(TRACE_ARGS_CAP + 10) } } as AgentEvent, 2);
  clock = 140;
  collector.observe({ type: "tool_execution_end", toolCallId: "a", toolName: "bash", result: { content: [{ type: "text", text: long }] }, isError: false } as AgentEvent, 2);
  collector.observe({ type: "tool_execution_end", toolCallId: "b", toolName: "web", result: { content: [] }, isError: true, durationMs: 7 } as AgentEvent, 3);
  const [first, second] = collector.records;
  expect(first).toMatchObject({ round: 2, callId: "a", tool: "bash", resultChars: long.length, isError: false, durationMs: 40 });
  expect(first!.args.length).toBe(TRACE_ARGS_CAP);
  expect(first!.result.length).toBe(TRACE_RESULT_CAP);
  expect(second).toMatchObject({ round: 3, tool: "web", args: "", result: "", isError: true, durationMs: 7 });
});

test("a trace with calls is written 0o600 in a 0o700 directory, scrubbed of secrets, with summary counts and recovered tools", () => {
  const dir = home();
  const stages: string[] = [];
  const secret = "envsecretvalue-1234567890";
  const summary = writeTurnTrace({
    personaDir: dir, conv: "thread:id:4", seq: 42, envValues: [secret], onStage: (stage) => void stages.push(stage),
    records: [
      record("bash", true, { args: JSON.stringify({ cmd: `curl -H "x: ${secret}"` }) }),
      record("bash", false, { result: "sk-abcdefghijklmnop done" }),
      record("web", false),
    ],
  });
  expect(summary).toEqual({ relPath: "turns/thread_id_4/42.jsonl", absPath: join(dir, "turns/thread_id_4/42.jsonl"), calls: 3, errors: 1, recoveredTools: ["bash"] });
  const raw = readFileSync(summary!.absPath, "utf8");
  expect(raw).not.toContain(secret);
  expect(raw).not.toContain("sk-abcdefghijklmnop");
  expect(raw).toContain("[secret]");
  const lines = raw.trim().split("\n").map((line) => JSON.parse(line) as TraceRecord);
  expect(lines.map((line) => Object.keys(line))).toEqual(Array(3).fill(["round", "callId", "tool", "args", "result", "resultChars", "isError", "durationMs"]));
  expect(statSync(summary!.absPath).mode & 0o777).toBe(0o600);
  expect(statSync(join(dir, "turns/thread_id_4")).mode & 0o777).toBe(0o700);
  expect(stages).toEqual([]);
});

test("a turn with no call writes no file, and a failed write is one stage line, not a throw (E3)", () => {
  const dir = home();
  expect(writeTurnTrace({ personaDir: dir, conv: "self", seq: 1, records: [], envValues: [], onStage: () => undefined })).toBeUndefined();
  expect(() => statSync(join(dir, "turns"))).toThrow();
  writeFileSync(join(dir, "turns"), "a file where the directory goes");
  const stages: string[] = [];
  expect(writeTurnTrace({ personaDir: dir, conv: "self", seq: 1, records: [record("bash", false)], envValues: [], onStage: (stage) => void stages.push(stage) })).toBeUndefined();
  expect(stages).toEqual(["turn_trace_failed"]);
});

test("recoveredToolsOf names a tool only when it succeeded after failing, and parseTraceLine reads a line as searchable text", () => {
  expect(recoveredToolsOf([record("b", false), record("b", true), record("a", true), record("a", false), record("c", true)])).toEqual(["a"]);
  expect(parseTraceLine(JSON.stringify(record("bash", false, { args: "{\"cmd\":\"ls\"}", result: "a\nb" })))).toBe("[bash] {\"cmd\":\"ls\"} -> a b");
  expect(parseTraceLine(JSON.stringify(record("web", true, { result: "timeout" })))).toBe("[web] {} -> error: timeout");
  expect(parseTraceLine("not json")).toBeUndefined();
  expect(parseTraceLine("{\"x\":1}")).toBeUndefined();
});
