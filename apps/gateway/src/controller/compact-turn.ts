// The isolated maintenance compaction turn (d-compact-isolation-1): Plan B of the idle compaction
// (`ops/idle-compact.ts`) runs here, never through `talk()`. It reads the conversation's own context as a
// brain turn would, minus the voice-reply contract and the deferred-tools line, and runs pi's agent loop
// with exactly two tools, both bound to that one conversation: `conversation_read` and
// `compact_conversation`. Any other tool the model names is unknown to the loop and fails as such.
// It writes no `wake`, `agent_said` or `turn_failed` row, saves no turn trace, keeps no `/context`
// reading and touches no presence: the only row it can write is the `summary` the tool keeps. Each
// request is in the prompt record as `compact-<conv>` (rule K8), so `latest-controller-<conv>` stays the
// owner turn's. A summary is never written once the signal is aborted (E8).
//
// `generateCandidate` is the same turn in candidate mode (k-compact-stage-1): its history comes from `peekHistory`, so the
// k-cachewindow-1 head never moves, and `compact_conversation` checks `through <= maxThrough` and that `through` is a history
// line of `conv` above its floor, then keeps `{ summaryText, through }` in memory: the turn writes no row at all.
//
// Caller: `wiring/controller.ts` builds it and `wiring/channels.ts` gives `run` to the idle compaction job; `generateCandidate`
// goes to the staged compactor (`ops/staged-compact.ts`).
// A test passes a temp database, a fixed context, a scripted model registry and a temp prompt directory.

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { runAgentLoop, type AgentTool } from "@earendil-works/pi-agent-core";
import type { ToolExecutionApi, ToolExecutionResult, ToolRegistration } from "@earendil-works/pi-durable";
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { getCurrentTools, toToolDeclaration, type AssistantMessage, type Message, type ThinkingLevel } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import { splitReasoning } from "../agent/reasoning-split";
import { createCompactConversation } from "../coordinator/compact";
import { createConversationRead } from "../coordinator/conversation-read";
import { HISTORY_KINDS, readFloor, type Conv, type Journal } from "../coordinator/journal";
import type { Threads } from "../coordinator/threads";
import { recordPrompt } from "../ops/prompt-record";
import { buildContext, type ContextDeps } from "./context";
import { sessionKey } from "./turn";

/** A maintenance turn makes at most this many model requests: reading, then one summary, with room for one refusal. */
export const MAX_COMPACT_ROUNDS = 4;

export type CompactTurnDeps = {
  /** The controller turn's own context deps; the runner strips the spoken-reply lines and the deferred-tools line. */
  context: ContextDeps;
  database: SqliteDatabase;
  threads: Pick<Threads, "existing" | "label">;
  /** The brain's model of the conversation (`controllerOf` in `wiring/controller.ts`). */
  controller(conv: Conv, mind: "brain"): { provider: string; model: string; thinking: string };
  models: Pick<Models, "getModel" | "streamSimple">;
  /** As the controller turn's: the model when the registry lacks the chosen pair. */
  fallback?: { provider: string; model: string; thinking: string };
  /** The home whose prompt record the runner writes (rule K8). */
  promptDir: string;
  /** The secret values `conversation_read` scrubs from every line it returns (K12). */
  envValues?: () => readonly string[];
  onStage(stage: string, fields?: Record<string, unknown>): void;
  /** The read-only window (k-history-view-1) candidate mode builds its history from; `generateCandidate` needs it. */
  peek?: Pick<Journal, "peekHistory">;
};

export type CompactTurnInput = { conv: Conv; input: string; signal: AbortSignal };
export type CompactTurnResult = { outcome: "compacted" | "no_change" | "aborted"; rounds: number };
/** A summary kept in memory by candidate mode, never written by it. */
export type StagedSummary = { summaryText: string; through: number };
export type CandidateTurnInput = CompactTurnInput & { maxThrough: number };
export type CandidateTurnResult = { outcome: "staged" | "no_change" | "aborted"; rounds: number; candidate?: StagedSummary };

const ZERO_USAGE: AssistantMessage["usage"] = {
  input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** The text parts of a durable tool's result. */
const textOf = (result: ToolExecutionResult): string =>
  (result.output ?? []).flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");

export function createCompactTurn(deps: CompactTurnDeps) {
  const read = createConversationRead({ database: deps.database, threads: deps.threads, timeZone: deps.context.timeZone, envValues: deps.envValues });
  const compact = createCompactConversation({ database: deps.database, threads: deps.threads, now: deps.context.now });
  // No spoken-reply line and no deferred tools: the turn is heard by nobody and can load nothing.
  const context: ContextDeps = { ...deps.context, oneMind: () => false, speech: () => "", deferredLine: async () => undefined };
  const peek = deps.peek;
  // Candidate mode reads the window without moving its head, so a background turn never shifts the foreground's prefix.
  const peekContext: ContextDeps | undefined = peek === undefined ? undefined
    : { ...context, journal: { ...context.journal, history: (conv, budget) => peek.peekHistory(conv, budget).then((view) => view.events) } };

  /** The candidate-mode `compact_conversation`: the same name and schema, checks against the database, and a capture instead of a write. */
  const stagingTool = (conv: Conv, maxThrough: number, keep: (staged: StagedSummary) => void) => ({
    name: compact.name,
    description: compact.description,
    parameters: compact.parameters,
    execute: async (args: { summary: string; through: number }): Promise<ToolExecutionResult> => {
      const say = (text: string): ToolExecutionResult => ({ output: [{ type: "text", text }] });
      const shown = deps.threads.label(conv);
      if (args.through > maxThrough) return say(`refused: line #${args.through} is among the recent turns of ${shown} kept verbatim; a summary here reaches at most line #${maxThrough}.`);
      const { floor } = await readFloor(deps.database, conv);
      if (args.through <= floor) return say(`refused: ${shown}'s history starts after line #${floor}.`);
      const own = await deps.database.get<{ seq: number }>(
        `SELECT seq FROM ha_events WHERE seq = ? AND conv = ? AND kind IN (${HISTORY_KINDS.map(() => "?").join(", ")})`,
        args.through,
        conv,
        ...HISTORY_KINDS,
      );
      if (own === undefined) return say(`refused: #${args.through} is not a line of ${shown}.`);
      keep({ summaryText: args.summary, through: args.through });
      return say(`kept: the summary of ${shown} through line #${args.through} is staged; it replaces those lines when the window next moves.`);
    },
  });

  async function run(given: CompactTurnInput): Promise<CompactTurnResult> {
    return turn(given);
  }

  async function generateCandidate(given: CandidateTurnInput): Promise<CandidateTurnResult> {
    if (peekContext === undefined) throw new Error("candidate mode needs peek (journal.peekHistory)");
    let candidate: StagedSummary | undefined;
    const tool = stagingTool(given.conv, given.maxThrough, (staged) => { candidate = staged; });
    // boundary: the staging tool has the registration's name, description, schema and an execute the bound wrapper calls.
    const result = await turn(given, peekContext, tool as unknown as ToolRegistration);
    if (result.outcome === "compacted" && candidate !== undefined) return { outcome: "staged", rounds: result.rounds, candidate };
    return { outcome: result.outcome === "aborted" ? "aborted" : "no_change", rounds: result.rounds };
  }

  async function turn({ conv, input, signal }: CompactTurnInput, turnContext: ContextDeps = context, summaryTool?: ToolRegistration): Promise<CompactTurnResult> {
    const chosen = deps.controller(conv, "brain");
    const own = deps.models.getModel(chosen.provider, chosen.model);
    const choice = own === undefined && deps.fallback !== undefined ? deps.fallback : chosen;
    const model = own ?? (deps.fallback === undefined ? undefined : deps.models.getModel(deps.fallback.provider, deps.fallback.model));
    if (model === undefined) throw new Error(`controller model ${choice.provider}/${choice.model} is not in the catalog`);
    // No trigger row exists, so every history row is before it.
    const built = await buildContext(turnContext, conv, { seq: Number.MAX_SAFE_INTEGER, text: input, wake: true });
    const messages: Message[] = built.messages.map((message): Message =>
      message.role === "user"
        ? { role: "user", content: message.text, timestamp: 0 }
        : { role: "assistant", content: [{ type: "text", text: message.text }], api: model.api, provider: model.provider, model: model.id, usage: ZERO_USAGE, stopReason: "stop", timestamp: 0 });
    const shown = deps.threads.label(conv);
    let compacted = false;
    /** One of the two tools, refused for any conversation but `conv`; `compact_conversation` is also refused once aborted. */
    const bound = (tool: ToolRegistration): AgentTool => ({
      name: tool.name,
      label: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      async execute(_toolCallId, params) {
        // A boundary: pi validated `params` against this tool's schema.
        const args = params as { conversation: string };
        const named = deps.threads.existing(args.conversation);
        const refuse = (reason: string) => ({ content: [{ type: "text" as const, text: `refused: ${reason}.` }], isError: true, details: {} });
        if ("refused" in named) return refuse(named.refused);
        if (named.conv !== conv) return refuse(`this turn may only use ${tool.name} on ${shown}`);
        if (tool.name === compact.name && signal.aborted) return refuse("the turn was stopped");
        // A boundary: neither tool reads the api; the harness context carries no turn signal.
        const result = await tool.execute(params as object, {} as ToolExecutionApi, BACKGROUND_CONTEXT);
        if ("kind" in result && result.kind !== undefined) return refuse(`${tool.name} asked to park`);
        const text = textOf(result);
        if (tool.name === compact.name && text.startsWith("kept:")) compacted = true;
        return { content: [{ type: "text", text }], isError: false, details: {} };
      },
    });
    // A boundary: both registrations are durable tools of this module; their params are typed by their own schema.
    const tools = [bound(read as unknown as ToolRegistration), bound(summaryTool ?? compact as unknown as ToolRegistration)];
    const system: Message = { role: "system", content: built.system, toolsAdded: tools.map(toToolDeclaration), timestamp: 0 };
    let rounds = 0;
    let last: AssistantMessage | undefined;
    let failure: { error: unknown } | undefined;
    await runAgentLoop(
      [messages[messages.length - 1]!],
      { messages: [system, ...messages.slice(0, -1)], tools },
      {
        model,
        convertToLlm: (given) => given,
        toolExecution: "sequential",
        ...(choice.thinking === "off" ? {} : { reasoning: choice.thinking as ThinkingLevel }),
        onPayload: (payload, given) => splitReasoning(given, payload),
        finishTurn: () => (signal.aborted || compacted || rounds >= MAX_COMPACT_ROUNDS ? { action: "end" } : undefined),
      },
      async (event) => {
        if (event.type === "message_end" && event.message.role === "assistant") last = event.message;
      },
      signal,
      (given, request, options) => {
        rounds += 1;
        recordPrompt({
          kind: `compact-${conv}`,
          model: `${model.provider}/${model.id}`,
          system: built.system,
          tools: getCurrentTools(request.messages).map((tool) => ({ name: tool.name, description: tool.description, schema: tool.parameters })),
          input,
          historyCount: messages.length - 1,
        }, deps.promptDir);
        return deps.models.streamSimple(given, request, { ...options, sessionId: sessionKey(conv, "brain") });
      },
    ).catch((error: unknown) => { failure = { error }; });
    const outcome = compacted ? "compacted" : signal.aborted ? "aborted" : "no_change";
    deps.onStage("compact_turn_done", { conv, outcome, rounds, ...(summaryTool === undefined ? {} : { mode: "candidate" }) });
    if (outcome === "aborted") return { outcome, rounds };
    if (failure !== undefined) throw failure.error;
    if (last?.stopReason === "error") throw new Error(last.errorMessage ?? "the model call failed");
    return { outcome, rounds };
  }

  return { run, generateCandidate };
}

export type CompactTurn = ReturnType<typeof createCompactTurn>;
