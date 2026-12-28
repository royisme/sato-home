// Purpose: the trace note (k-turntrace-1) is one factual self_input for a non-self brain turn with 6 or more calls or an error then success, and its archive writes, reindexes and notes without ever throwing (E3).
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TraceRecord, TurnTraceSummary } from "../agent/turn-trace";
import type { NewNotification } from "../reach/notify";
import type { Notification } from "../types";
import { enqueueTraceNote, shouldNotifyTrace, TRACE_NOTE_MIN_CALLS, traceArchiveOf, traceNoteInput } from "./trace-note";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const summary = (calls: number, errors = 0, recoveredTools: string[] = []): TurnTraceSummary =>
  ({ relPath: "turns/telegram/9.jsonl", absPath: "/x/turns/telegram/9.jsonl", calls, errors, recoveredTools });

const sink = () => {
  const rows: NewNotification[] = [];
  const announced: Notification[] = [];
  const stages: string[] = [];
  return {
    rows, announced, stages,
    // A boundary: the fake notifier hands back what it was given as the stored row.
    notifier: { enqueue: async (row: NewNotification) => { rows.push(row); return row as unknown as Notification; } },
    announce: (row: Notification) => void announced.push(row),
    onStage: (stage: string) => void stages.push(stage),
    label: (conv: string) => (conv === "thread:id:4" ? "thread:french" : conv),
  };
};

test("shouldNotifyTrace fires at 6 calls or on a recovered tool, and the input states facts only", () => {
  expect(TRACE_NOTE_MIN_CALLS).toBe(6);
  expect(shouldNotifyTrace(summary(5))).toBe(false);
  expect(shouldNotifyTrace(summary(6))).toBe(true);
  expect(shouldNotifyTrace(summary(2, 1, ["bash"]))).toBe(true);
  expect(traceNoteInput({ conv: "thread:id:4", seq: 9, label: sink().label, summary: summary(2, 1, ["bash", "web"]) })).toBe(
    "[trace] Your brain turn in thread:french (reply to #9) made 2 tool calls (1 failed; recovered: bash, web). Scrubbed trace: turns/telegram/9.jsonl. The owner did not ask for anything.",
  );
  expect(traceNoteInput({ conv: "telegram", seq: 9, label: sink().label, summary: summary(7) })).toBe(
    "[trace] Your brain turn in telegram (reply to #9) made 7 tool calls (0 failed). Scrubbed trace: turns/telegram/9.jsonl. The owner did not ask for anything.",
  );
});

test("enqueueTraceNote writes one self_input for self and announces it; never for self, nor below the threshold", async () => {
  const s = sink();
  expect(await enqueueTraceNote({ ...s, conv: "telegram", seq: 9, summary: summary(6) })).toBe(true);
  expect(s.rows.map((row) => [row.taskId, row.kind, row.via, row.conv])).toEqual([["self:trace:telegram:9", "self_input", "wake", "self"]]);
  expect(s.announced).toHaveLength(1);
  expect(await enqueueTraceNote({ ...s, conv: "self", seq: 10, summary: summary(9, 1, ["bash"]) })).toBe(false);
  expect(await enqueueTraceNote({ ...s, conv: "telegram", seq: 11, summary: summary(3) })).toBe(false);
  expect(s.rows).toHaveLength(1);
});

test("a notifier that throws is one trace_note_failed stage line, not a throw (E3)", async () => {
  const s = sink();
  const notifier = { enqueue: async (): Promise<Notification> => { throw new Error("db closed"); } };
  expect(await enqueueTraceNote({ ...s, notifier, conv: "telegram", seq: 9, summary: summary(6) })).toBe(false);
  expect(s.stages).toEqual(["trace_note_failed"]);
});

test("traceArchiveOf writes the trace, reindexes its file and notes it; a failing reindex still notes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "k-turntrace-1-note-"));
  dirs.push(dir);
  const s = sink();
  const reindexed: string[] = [];
  const records: TraceRecord[] = [true, false].map((isError, index) =>
    ({ round: 1, callId: `c${index}`, tool: "bash", args: "{}", result: "", resultChars: 0, isError, durationMs: 1 }));
  const archive = traceArchiveOf({ ...s, personaDir: dir, envValues: () => [], reindex: async (path) => { reindexed.push(path); throw new Error("index locked"); } });
  const turn = { conv: "telegram", seq: 3, records };
  const written = await archive.save(turn);
  expect(written?.relPath).toBe("turns/telegram/3.jsonl");
  expect(existsSync(join(dir, "turns/telegram/3.jsonl"))).toBe(true);
  await archive.saved!(turn, written!);
  expect(reindexed).toEqual([join(dir, "turns/telegram/3.jsonl")]);
  expect(s.stages).toEqual(["turn_trace_failed", "trace_note"]);
  expect(s.rows.map((row) => row.taskId)).toEqual(["self:trace:telegram:3"]);
});
