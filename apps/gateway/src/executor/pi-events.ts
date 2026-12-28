// The wire-event half of the pi backend: one record of pi's stdout (`pi --mode rpc`, docs/rpc.md and
// json.md) becomes task events and a change of the run state the session shares with this handler.
// Kept apart from pi-session.ts, which owns the child, its commands and the handle, so both stay readable.
// Callers: executor/pi-session.ts.

import { approvalOf, findingOf, hostCallOf, lastLineOf, progressOf, questionOf, refusalOf, verdictOf, textOf, HOST_EXEC_TITLE, RUN_FEATURE_TITLE, WEB_SEARCH_TITLE, WEB_FETCH_TITLE, type AssistantMessage, type ContentBlock, type Wire } from "./pi-wire";
import type { TaskEvent, TaskLive } from "./types";
import { webFetchOptionsOf, webSearchOptionsOf } from "../agent/web-options";

/** What the wire handler and the session both read and write; neither keeps a copy of a field. */
export type PiState = {
  /** The approval dialogs the owner may still answer, by request id. */
  parked: Set<string>;
  /** The questions the owner may still answer (s-ask-1): the request id and its options. */
  questions: Map<string, { question: string; options: string[] }>;
  /** The host_exec and web dialogs the host still owes an answer, by request id. */
  hostCalls: Set<string>;
  /** Commands whose response someone waits for (an abort, a get_state). */
  waiting: Map<string, () => void>;
  notifyResult: (() => void) | undefined;
  resultCount: number;
  /** Between a prompt and its result: a child that exits here failed, it did not finish. */
  runOpen: boolean;
  // Interrupt steers whose abort result has not arrived yet: those results are not the task's end.
  pendingInterrupts: number;
  sessionId: string | undefined;
  initEmitted: boolean;
  lastText: string;
  lastError: string | undefined;
  costUsd: number;
  /** The running tool calls and their last output line (s-prog-1); the session hands it to the driver. */
  live: TaskLive;
  /** The text of the last `tool_execution_update`: an update that repeats it moved nothing. */
  lastPartial: string;
};

export const newPiState = (resumeSessionId: string | undefined): PiState => ({
  parked: new Set(),
  questions: new Map(),
  hostCalls: new Set(),
  waiting: new Map(),
  notifyResult: undefined,
  resultCount: 0,
  runOpen: false,
  pendingInterrupts: 0,
  sessionId: resumeSessionId,
  initEmitted: false,
  lastText: "",
  lastError: undefined,
  costUsd: 0,
  live: { tools: [], line: "", moves: 0, movedAt: 0 },
  lastPartial: "",
});

/** A bash call's own `timeout` argument in seconds; any other tool, or a missing value, has none. */
const timeoutOf = (block: ContentBlock): number | undefined => {
  if (block.name !== "bash" || block.arguments === null || typeof block.arguments !== "object") return undefined;
  const timeout = (block.arguments as { timeout?: unknown }).timeout;
  return typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0 ? timeout : undefined;
};

/** Nothing runs: the tools and their output are gone (their results, or the run's end, said so). */
const clearLive = (state: PiState, at: number) => {
  const { live } = state;
  if (live.tools.length === 0 && live.line === "") return;
  live.tools.length = 0;
  live.line = "";
  live.moves += 1;
  live.movedAt = at;
  state.lastPartial = "";
};

/** What the handler needs from the session: the event queue, the child's stdin and the resumed id. */
export type PiWireIo = {
  emit: (event: TaskEvent) => void;
  write: (record: Wire) => string;
  resumeSessionId: string | undefined;
  /** Epoch milliseconds; a test pins it. */
  now: () => number;
};

export function createWireHandler(state: PiState, io: PiWireIo): (record: Wire) => void {
  const { emit, write } = io;
  return (record) => {
    const type = record.type;
    if (type === "response") {
      if (record.command === "get_state" && record.success === true && !state.initEmitted) {
        const data = record.data as { sessionId?: unknown } | undefined;
        const session = typeof data?.sessionId === "string" ? data.sessionId : io.resumeSessionId;
        if (session !== undefined) {
          state.sessionId = session;
          state.initEmitted = true;
          emit({ type: "init", sessionId: session });
        }
      }
      // pi refused the prompt before any run started (rpc preflight), so no `agent_settled` follows.
      if (record.command === "prompt" && record.success === false && state.runOpen) {
        emit({ type: "result", ok: false, text: String(record.error), costUsd: state.costUsd });
        state.resultCount += 1;
        state.runOpen = false;
        state.notifyResult?.();
        state.notifyResult = undefined;
      }
      const id = typeof record.id === "string" ? record.id : undefined;
      if (id !== undefined) {
        state.waiting.get(id)?.();
        state.waiting.delete(id);
      }
      return;
    }

    if (type === "message_end") {
      const message = record.message as AssistantMessage | undefined;
      if (message?.role !== "assistant") return;
      const blocks = Array.isArray(message.content) ? (message.content as ContentBlock[]) : [];
      const texts: string[] = [];
      for (const block of blocks) {
        if (block.type === "text" && typeof block.text === "string" && block.text !== "") {
          texts.push(block.text);
          emit({ type: "progress", text: block.text });
        } else if (block.type === "toolCall") {
          emit({
            type: "tool_use",
            id: String(block.id),
            tool: String(block.name),
            input: block.arguments ?? {},
          });
          const timeoutS = timeoutOf(block);
          state.live.tools.push({
            id: String(block.id),
            kind: String(block.name),
            startedAt: io.now(),
            ...(timeoutS === undefined ? {} : { timeoutS }),
          });
          state.live.moves += 1;
          state.live.movedAt = io.now();
        }
      }
      if (texts.length > 0) state.lastText = texts.join("\n\n");
      // Each assistant message carries the usage of its own response; the sum is this session's spend.
      const cost = message.usage?.cost?.total;
      if (typeof cost === "number") state.costUsd += cost;
      state.lastError =
        message.stopReason === "error"
          ? typeof message.errorMessage === "string"
            ? message.errorMessage
            : "the model call failed"
          : undefined;
      return;
    }

    // A running tool emits no task event, but pi streams its output (the bash tool's rolling tail):
    // the last line is what the task is doing, and any change of the text is the tool being alive.
    if (type === "tool_execution_update") {
      const text = textOf((record.partialResult as { content?: unknown } | undefined)?.content);
      if (text === state.lastPartial) return;
      state.lastPartial = text;
      const line = lastLineOf(text);
      if (line !== "") state.live.line = line;
      state.live.moves += 1;
      state.live.movedAt = io.now();
      return;
    }

    if (type === "tool_execution_end") {
      const result = record.result as { content?: unknown } | undefined;
      // Preserve pi's execution outcome and monotonic duration at the wire boundary (d-pierr-1).
      const isError = typeof record.isError === "boolean" ? record.isError : undefined;
      const durationMs =
        typeof record.durationMs === "number" && Number.isFinite(record.durationMs) && record.durationMs >= 0
          ? record.durationMs
          : undefined;
      emit({
        type: "tool_result",
        toolUseId: String(record.toolCallId),
        text: textOf(result?.content),
        ...(isError === undefined ? {} : { isError }),
        ...(durationMs === undefined ? {} : { durationMs }),
      });
      const at = state.live.tools.findIndex((tool) => tool.id === String(record.toolCallId));
      if (at >= 0) state.live.tools.splice(at, 1);
      if (state.live.tools.length === 0) state.live.line = "";
      state.lastPartial = "";
      state.live.moves += 1;
      state.live.movedAt = io.now();
      return;
    }

    if (type === "extension_ui_request") {
      // The gate inside the child reports a path it refuses (s-sbx-2): the owner is told, and no
      // card is made, because nobody was asked.
      if (record.method === "notify") {
        // The executor's own report_progress call (s-prog-6): kept in the live record, and any call
        // counts as the task being alive.
        const report = progressOf(record.message);
        if (report !== undefined) {
          state.live.report = report;
          state.live.moves += 1;
          return;
        }
        // The executor's report_finding call (k-finding-1): one event, and it counts as the task being alive.
        const finding = findingOf(record.message);
        if (finding !== undefined) {
          emit({ type: "finding", text: finding });
          state.live.moves += 1;
          return;
        }
        const refusal = refusalOf(record.message);
        if (refusal !== undefined)
          emit({ type: "grant", path: refusal.path, outcome: "refused", reason: refusal.reason });
        // Every verdict the gate made (s-aud-1): one row per tool call, persisted by the task layer.
        const verdict = verdictOf(record.message);
        if (verdict !== undefined) emit({ type: "verdict", ...verdict });
        return;
      }
      // A question the ask tool asked (s-ask-1): the owner chooses, the answer is data.
      if (record.method === "select") {
        const requestId = String(record.id);
        const question = questionOf(record);
        state.questions.set(requestId, question);
        emit({ type: "question", requestId, ...question });
        return;
      }
      // The approval gate's card (pi-approval-ext.ts): the owner allows or denies the call.
      if (record.method === "confirm") {
        const requestId = String(record.id);
        const { tool, input } = approvalOf(record);
        state.parked.add(requestId);
        emit({ type: "approval_request", requestId, tool, input });
        return;
      }
      // k-ctltools-1 / k-secret-2: web and run_feature calls carry only their validated arguments to the gateway, never to a card.
      if (
        record.method === "editor" &&
        (record.title === WEB_SEARCH_TITLE || record.title === WEB_FETCH_TITLE || record.title === RUN_FEATURE_TITLE)
      ) {
        const input = hostCallOf(record);
        const requestId = String(record.id);
        if (record.title === WEB_SEARCH_TITLE && typeof input?.query === "string" && input.query.length > 0) {
          state.hostCalls.add(requestId);
          emit({ type: "host_call", requestId, tool: "web_search", input: { query: input.query, ...webSearchOptionsOf(input) } });
          return;
        }
        if (record.title === WEB_FETCH_TITLE && typeof input?.url === "string" && input.url.length > 0) {
          state.hostCalls.add(requestId);
          emit({ type: "host_call", requestId, tool: "web_fetch", input: { url: input.url, ...webFetchOptionsOf(input) } });
          return;
        }
        if (record.title === RUN_FEATURE_TITLE && typeof input?.name === "string" && input.name.length > 0) {
          const args = input.args;
          if (args === undefined || (Array.isArray(args) && args.every((item): item is string => typeof item === "string"))) {
            state.hostCalls.add(requestId);
            emit({ type: "host_call", requestId, tool: "run_feature", input: { name: input.name, args: args ?? [] } });
            return;
          }
        }
      }
      // A host_exec call (pi-ask-ext.ts): the params ride in the prefill, and the host answers with
      // the tool result through `reply`. An unparsable one is refused like any other editor dialog.
      if (record.method === "editor" && record.title === HOST_EXEC_TITLE) {
        const input = hostCallOf(record);
        if (input !== undefined) {
          const requestId = String(record.id);
          state.hostCalls.add(requestId);
          emit({ type: "approval_request", requestId, tool: "host_exec", input });
          return;
        }
      }
      // A dialog nobody here answers would block the run forever: the free-text ones are refused
      // at once, and the fire-and-forget methods need no answer at all.
      if (record.method === "input" || record.method === "editor")
        write({ type: "extension_ui_response", id: String(record.id), cancelled: true });
      return;
    }

    if (type === "agent_settled") {
      // The run is over: a call whose end pi never sent (an abort) does not run any more.
      clearLive(state, io.now());
      if (state.pendingInterrupts > 0) {
        // The abort of an interrupt steer: the new instruction's result is the task's.
        state.pendingInterrupts -= 1;
        state.resultCount += 1;
        state.runOpen = false;
        state.notifyResult?.();
        state.notifyResult = undefined;
        return;
      }
      const aborted = record.aborted === true;
      const text = state.lastError ?? state.lastText;
      emit({ type: "result", ok: !aborted && state.lastError === undefined, text, costUsd: state.costUsd });
      state.resultCount += 1;
      state.runOpen = false;
      state.notifyResult?.();
      state.notifyResult = undefined;
      return;
    }
  };
}
