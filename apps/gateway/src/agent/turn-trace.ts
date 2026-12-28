// The scrubbed tool trace of one brain turn (k-turntrace-1). A controller turn keeps no tool call in its
// conversation history, so a brain turn (`self`, a thread or an owner conversation, never the mouth) that called
// tools leaves one JSONL file under `<personaDir>/turns/<safeConv>/<seq>.jsonl`: one line per finished call, its
// arguments and result cut to fixed caps, each line scrubbed of secrets before it is written (K12). The search
// index reads these files (agent/search-index.ts, `parseTraceLine`, `scopeOfTraceDir`). Writing never fails the
// turn (E3): an error is one `turn_trace_failed` stage line.
//
// Callers: controller/turn.ts (`createTraceCollector`, `saveTrace`, `afterTrace`), ops/trace-note.ts
// (`writeTurnTrace`), agent/search-index.ts. A test passes a temp persona directory.

import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentEvent } from "@earendil-works/pi-agent-core";
import { scrubSecrets, type Stage } from "./memory";

/** The directory of the persona home that holds the traces. */
export const TURNS_DIR = "turns";
/** Characters of a call's arguments (as JSON) kept in a trace line. */
export const TRACE_ARGS_CAP = 1000;
/** Characters of a call's result text kept in a trace line; `resultChars` keeps the original length. */
export const TRACE_RESULT_CAP = 2000;

/** One finished tool call of a turn, as a trace line holds it. */
export type TraceRecord = {
  round: number;
  callId: string;
  tool: string;
  args: string;
  result: string;
  resultChars: number;
  isError: boolean;
  durationMs: number;
};

/** What a written trace file holds, in counts. */
export type TurnTraceSummary = {
  /** The file relative to the persona home, `turns/<safeConv>/<seq>.jsonl`. */
  relPath: string;
  absPath: string;
  calls: number;
  errors: number;
  /** Distinct tool names, sorted, that failed earlier in the turn and succeeded later in it. */
  recoveredTools: string[];
};

/** The turn a trace belongs to. */
export type TraceTurn = { conv: string; seq: number; records: TraceRecord[] };

/** The archive a controller turn hands its records to; absent, a turn writes no trace. */
export type TraceArchive = {
  save(turn: TraceTurn): Promise<TurnTraceSummary | undefined>;
  /** Called after the turn's `agent_said` row is written. */
  saved?(turn: TraceTurn, summary: TurnTraceSummary): Promise<void>;
};

const OWNER_CONVS = new Set(["page", "device", "telegram", "chat"]);

/** A conversation's directory name: every character other than a letter, digit or `-` becomes `_`, so no separator or `..` remains. */
export const safeConvDir = (conv: string): string => conv.replace(/[^A-Za-z0-9-]/g, "_") || "_";

/** The search scope of a trace directory, or undefined for a name no conversation gives. */
export function scopeOfTraceDir(dir: string): string | undefined {
  if (OWNER_CONVS.has(dir)) return "owner";
  if (dir === "self") return "self";
  const thread = /^thread_id_(\d+)$/.exec(dir);
  return thread === null ? undefined : `thread:id:${thread[1]}`;
}

const cut = (text: string, cap: number): string => (text.length > cap ? text.slice(0, cap) : text);

/** The text blocks of a tool result, joined; anything else gives an empty string. */
function resultText(result: unknown): string {
  const content = typeof result === "object" && result !== null && "content" in result ? result.content : undefined;
  if (!Array.isArray(content)) return typeof result === "string" ? result : "";
  return content
    .map((block: unknown) => (typeof block === "object" && block !== null && "text" in block && typeof block.text === "string" ? block.text : ""))
    .filter((text) => text !== "")
    .join("\n");
}

const argsText = (args: unknown): string => {
  try {
    return JSON.stringify(args) ?? "";
  } catch {
    return String(args);
  }
};

/** Collects the finished tool calls of one turn from the agent loop's events. */
export function createTraceCollector(now: () => number) {
  const records: TraceRecord[] = [];
  const open = new Map<string, { args: string; at: number; round: number }>();
  return {
    records,
    observe(event: AgentEvent, round: number): void {
      if (event.type === "tool_execution_start") {
        open.set(event.toolCallId, { args: argsText(event.args), at: now(), round });
        return;
      }
      if (event.type !== "tool_execution_end") return;
      const start = open.get(event.toolCallId);
      open.delete(event.toolCallId);
      const text = resultText(event.result);
      records.push({
        round: start?.round ?? round,
        callId: event.toolCallId,
        tool: event.toolName,
        args: cut(start?.args ?? "", TRACE_ARGS_CAP),
        result: cut(text, TRACE_RESULT_CAP),
        resultChars: text.length,
        isError: event.isError,
        durationMs: event.durationMs ?? (start === undefined ? 0 : Math.max(0, now() - start.at)),
      });
    },
  };
}

/** Tools that failed and then succeeded later in the same turn, distinct and sorted. */
export function recoveredToolsOf(records: readonly TraceRecord[]): string[] {
  const failed = new Set<string>();
  const recovered = new Set<string>();
  for (const record of records) {
    if (record.isError) failed.add(record.tool);
    else if (failed.has(record.tool)) recovered.add(record.tool);
  }
  return [...recovered].sort();
}

/** Write one turn's scrubbed trace; no file for a turn with no call. Never throws (E3). */
export function writeTurnTrace(options: {
  personaDir: string;
  conv: string;
  seq: number;
  records: readonly TraceRecord[];
  envValues: readonly string[];
  onStage: Stage;
}): TurnTraceSummary | undefined {
  const { personaDir, conv, seq, records } = options;
  if (records.length === 0) return undefined;
  try {
    const dir = safeConvDir(conv);
    const relPath = `${TURNS_DIR}/${dir}/${seq}.jsonl`;
    const absPath = join(personaDir, TURNS_DIR, dir, `${seq}.jsonl`);
    mkdirSync(join(personaDir, TURNS_DIR, dir), { recursive: true, mode: 0o700 });
    // K12: every serialized line is scrubbed before it reaches the disk.
    const lines = records.map((record) => scrubSecrets(JSON.stringify(record), options.envValues));
    writeFileSync(absPath, `${lines.join("\n")}\n`, { mode: 0o600 });
    chmodSync(absPath, 0o600);
    return { relPath, absPath, calls: records.length, errors: records.filter((record) => record.isError).length, recoveredTools: recoveredToolsOf(records) };
  } catch (error) {
    options.onStage("turn_trace_failed", { conv, seq, message: error instanceof Error ? error.message : String(error) });
    return undefined;
  }
}

/** The searchable text of one trace line, `[<tool>] <args> -> <result>`, or undefined for a line that is not one. */
export function parseTraceLine(raw: string): string | undefined {
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null) return undefined;
    const { tool, args, result, isError } = value as Record<string, unknown>;
    if (typeof tool !== "string") return undefined;
    const said = typeof result === "string" ? result : "";
    return `[${tool}] ${typeof args === "string" ? args : ""} -> ${isError === true ? "error: " : ""}${said}`.replace(/\s+/g, " ").trim();
  } catch {
    return undefined;
  }
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The archive's save, guarded (E3): a throw is one stage line and no trace. */
export async function saveTrace(archive: TraceArchive | undefined, turn: TraceTurn, onStage: Stage): Promise<TurnTraceSummary | undefined> {
  if (archive === undefined || turn.records.length === 0) return undefined;
  try {
    return await archive.save(turn);
  } catch (error) {
    onStage("turn_trace_failed", { conv: turn.conv, seq: turn.seq, message: messageOf(error) });
    return undefined;
  }
}

/** The archive's after-row step, guarded (E3). */
export async function afterTrace(archive: TraceArchive | undefined, turn: TraceTurn, summary: TurnTraceSummary | undefined, onStage: Stage): Promise<void> {
  if (archive?.saved === undefined || summary === undefined) return;
  try {
    await archive.saved(turn, summary);
  } catch (error) {
    onStage("turn_trace_failed", { conv: turn.conv, seq: turn.seq, step: "saved", message: messageOf(error) });
  }
}
