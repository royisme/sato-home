// The controller turn (k-coord-1, design K1 and 6.2): a function with no state between calls. It
// builds the context from the store and runs pi's agent loop (`runAgentLoop` of
// `@earendil-works/pi-agent-core`, k-agentloop-1) on it with the controller model read at the start
// of the turn, until a round calls no tool, the k-cmd-1 rule ends it, or the signal aborts; no count
// of rounds ends it. The loop keeps no transcript: what it returns is dropped, and the journal stays
// the one history. A round that wrote text and whose calls were all commands with an `applied` or
// `accepted` receipt ends the turn (k-cmd-1). A MiniMax request asks for its reasoning in its own
// field (s-think-2), so it never reaches the text.
// Text is yielded as it arrives, and before a round's tool calls run `onSegmentEnd` is called, so a
// text channel sends the words written so far (d-seg-1); a failed or aborted response ends no
// segment, even one that had begun a tool call. A round's text ends where the model begins a tool
// call in its text (d-toolmarkup-1). The turn ends with its `agent_said` row; an aborted turn leaves
// that row to intake. A failed model call throws to intake, which records it. Each round's request
// is in the prompt record as `controller-<conv>` (rule K8).
// The turn has two minds (k-mind-1): a turn whose input has `mouth` runs on the mouth's model with its own view
// (`controller/mouth-view.ts`) and no tool, begins its reply with a mark that is cut from the text and told to
// `onRoute` (`controller/mouth-route.ts`, k-mouthroute-1), and is recorded as `mouth-<conv>`; any other turn is the brain.
// A turn speaks as one identity (k-bot-1): the butler, or a bot of a thread's `members:` line, whose
// turn runs on the bot's model with its own session key, keeps no `/context` reading, writes its
// row with `speaker` and is recorded as `controller-<conv>-<bot>`.
// On voice with one mind (k-voicejoin-1) the pump gives `joined`: owner words that arrive once a tool
// call has begun reach the same turn before its next request, and the pump writes the reply's row.
// Each conversation's newest turn leaves one reading in memory, its tokens and cache counts from the provider
// and its prompt parts with a mark against the turn before, which the owner's /context reads (k-ctxview-1).
// A brain turn's row carries `tool_calls`; one that called tools hands its records to `trace`, which writes a
// scrubbed trace and gives `trace` on the row; neither enters the history (k-turntrace-1, agent/turn-trace.ts).
// Before each later round a brain turn clears older large tool results of this turn to placeholders naming that
// trace; the placeholders reach the prompt record (k-turnclear-1, controller/turn-clear.ts).
// Every request passes the overflow guard: one past 95% of the model's budget is trimmed for itself, one refused for its
// length before any output is retried once trimmed, and what each left out reaches the prompt record (k-context-overflow-1).
//
// Caller: `coordinator/intake.ts`, built in `run.ts`. A test replaces `models` with a scripted stream.

import { createHash } from "node:crypto";
import { runAgentLoop, type AgentEvent, type AgentTool } from "@earendil-works/pi-agent-core";
import { getCurrentTools, toToolDeclaration, type AssistantMessage, type Message, type ThinkingLevel, type ToolCall } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import { calculateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { splitReasoning } from "../agent/reasoning-split";
import { afterTrace, createTraceCollector, safeConvDir, saveTrace, TURNS_DIR, type TraceArchive } from "../agent/turn-trace";
import type { QuestionSnapshots } from "../agent/task-commands";
import { twoMinds, unspokenYet } from "../coordinator/heard";
import { SILENT_MARKER, type Conv, type Journal } from "../coordinator/journal";
import type { VoiceTone } from "../types";
import { recordPrompt } from "../ops/prompt-record";
import { buildContext, type ContextDeps } from "./context";
import { mouthRoute, type Route } from "./mouth-route";
import type { BrainState } from "./mouth-view";
import { markParts, promptShape, type MarkedPart } from "./prompt-parts";
import { markupCut } from "./tool-markup";
import { createTurnClearer } from "./turn-clear";
import { recoverDeferredToolResults } from "./active-tools";
import type { TurnTools } from "./tool-runtime";
import type { OverflowStore } from "../agent/overflow-store";
import { createOverflowGuard, ZERO_USAGE } from "./context-overflow";

export type TurnDeps = {
  context: ContextDeps;
  tools: { forTurn(conv: Conv, triggerSeq: number, signal?: AbortSignal, identity?: string, asked?: TurnInput["asked"]): Promise<TurnTools> };
  journal: Pick<Journal, "add">;
  /** The model of one mind of the conversation: provider, model and thinking, read at the start of each turn (`self` may run on `controller.strong`, k-self-1; the mouth on `controller.mouth`, k-mind-1). */
  controller(conv: Conv, mind: Mind, identity?: string): { provider: string; model: string; thinking: string };
  /** The pi-ai model registry the gateway already uses; a test gives a scripted stream. */
  models: Pick<Models, "getModel" | "streamSimple">;
  /**
   * The model a turn runs on when the registry lacks the pair `controller` chose (k-provall-1: the file dropped its
   * model or block), with one `controller_model_missing` stage line; the gateway gives `CONTROLLER_CHOICES[0]`.
   * Absent, or missing too: the turn throws.
   */
  fallback?: { provider: string; model: string; thinking: string };
  /** The home whose prompt record the turn writes (rule K8). */
  promptDir: string;
  /** Where a brain turn's tool calls are archived (k-turntrace-1); absent: no trace is written. */
  trace?: TraceArchive;
  /** Where a brain turn's cleared tool results are saved whole (k-toolrepair-1); absent: placeholders name the trace only. */
  overflow?: OverflowStore;
  now(): number;
  onStage(stage: string, fields?: Record<string, unknown>): void;
  /** Staged compaction (k-compact-stage-1): awaited before a brain turn reads its window, and told when one ended; absent: nothing. */
  beforeBrainContext?(conv: Conv): Promise<unknown>;
  afterBrainTurn?(conv: Conv): void;
};

export type TurnInput = {
  conv: Conv;
  /** The trigger's `owner_said` seq: the reply's `reply_to` and the prefix of every call id. */
  seq: number;
  text: string;
  /** The channel's tag line, placed directly before the owner's words. */
  tag?: string;
  /** Vocal tone perceived by the voice judge, placed directly between tag and owner text (k-geminidecision-1). */
  tone?: VoiceTone;
  /** The channel speaks this reply (a Telegram voice note answered in `voice` mode); `device` and `page` are spoken by their conversation. */
  spoken?: true;
  signal: AbortSignal;
  onSegmentEnd?: () => void;
  /** Set on a mouth turn (k-mind-1): `brain` is what the running brain turn does, and `onRoute` gets the reply's mark when it is known and again when it changes (k-mouthroute-1). Absent: the brain. */
  mouth?: { brain?: BrainState; onRoute(route: Route): void };
  /** Set on a voice wake (k-cutwork-1): the mode it was admitted in, which its context and its row keep; absent: the live switch. */
  oneMind?: boolean;
  /** Set by the voice pump only (k-voicejoin-1): called once, at the turn's first `toolcall_start`. */
  onToolBegin?: () => void;
  /** Set by the voice pump only: the owner messages waiting to join, taken. Given, the turn writes no `agent_said` row. */
  joined?: () => Promise<{ seq: number; text: string; tag?: string }[]>;
  /** Set by the voice pump only: the seqs `joined` gave, before the request that carries them. */
  onJoin?: (seqs: number[]) => void;
  /** The bot this turn speaks as (k-bot-1); absent: the butler. */
  identity?: string;
  /** The questions `answer_task` may answer, bound by intake as the words arrived (evo-p1-fix); absent: read when the turn's tools are built. */
  asked?: Promise<QuestionSnapshots>;
};

/** Which mind a turn is (k-mind-1): the mouth answers each owner message at once, the brain is every wake turn. */
export type Mind = "mouth" | "brain";

/** The request's session key, `<mind>-<16 hex of sha256(conv)>`: ASCII for any conversation name (a thread's may be Chinese), because pi-ai copies it into HTTP headers (k-cachewindow-1). A bot's key hashes `conv + "\u0000" + bot`, so each member of a thread has its own upstream session (k-bot-1). */
export const sessionKey = (conv: Conv, mind: Mind, identity?: string): string =>
  `${mind}-${createHash("sha256").update(identity === undefined ? conv : `${conv}\u0000${identity}`, "utf8").digest("hex").slice(0, 16)}`;

/** What one conversation's newest turn carried (k-ctxview-1): the provider's counts and string lengths, never a model's estimate. */
export type ContextUse = {
  /** When the newest counted round ended. */
  at: number;
  /** `provider/id` of the model the turn ran on. */
  model: string;
  /** The model's context window in tokens; undefined when the catalog gives none or 0. */
  window: number | undefined;
  /** The turn's first counted round: its prompt, `cache.read + cache.write + cache.uncached`. */
  first: number;
  /** The newest counted round: `calculateContextTokens(usage)`, its prompt and its output. */
  used: number;
  /** The first counted round's prompt as the provider reported it: `cacheRead`, `cacheWrite` and `input` (uncached). */
  cache: { read: number; write: number; uncached: number };
  /** The first request's parts in join order, each marked against this conversation's previous reading (`controller/prompt-parts.ts`). */
  parts: MarkedPart[];
  /** The hash of each history message of this turn, which the next turn's history mark compares. */
  history: string[];
};

export type Controller = ReturnType<typeof createController>;

/** The receipt a tool result carries in `details` (k-cmd-1), read without trusting its shape. */
const receiptIn = (details: unknown): unknown =>
  typeof details === "object" && details !== null && "receipt" in details ? details.receipt : undefined;

export function createController(deps: TurnDeps) {
  /** Each conversation's newest brain reading (k-ctxview-1), kept in memory: a restart forgets it until that conversation's next brain turn; a mouth turn neither writes nor compares one (owner, d-ctxview-2: the brain's reading replaces the speaker's). */
  const uses = new Map<Conv, ContextUse>();

  async function* talk(input: TurnInput): AsyncIterable<string> {
    const { conv, seq, signal, identity } = input;
    const mind: Mind = input.mouth === undefined ? "brain" : "mouth";
    // A bot's turn keeps no reading: `/context` shows the butler's (k-bot-1).
    const reads = mind === "brain" && identity === undefined;
    const chosen = deps.controller(conv, mind, identity);
    const own = deps.models.getModel(chosen.provider, chosen.model);
    const fallback = own === undefined ? deps.fallback : undefined;
    if (fallback !== undefined) deps.onStage("controller_model_missing", { mind, provider: chosen.provider, model: chosen.model });
    const choice = fallback ?? chosen;
    const model = fallback === undefined ? own : deps.models.getModel(fallback.provider, fallback.model);
    if (model === undefined) throw new Error(`controller model ${choice.provider}/${choice.model} is not in the catalog`);
    if (mind === "brain") await deps.beforeBrainContext?.(conv);
    const context = await buildContext(deps.context, conv, {
      seq, oneMind: input.oneMind,
      text: input.text,
      ...(input.tag === undefined ? {} : { tag: input.tag }),
      ...(input.tone === undefined ? {} : { tone: input.tone }),
      ...(input.spoken === undefined ? {} : { spoken: input.spoken }),
      ...(input.mouth === undefined ? {} : { mouth: input.mouth }),
      ...(identity === undefined ? {} : { identity }),
    });
    // The mouth has no tool: what it cannot do it marks for the brain (k-mouthroute-1).
    const tools = input.mouth === undefined ? await deps.tools.forTurn(conv, seq, signal, identity, input.asked) : undefined;
    const messages: Message[] = context.messages.map((message): Message =>
      message.role === "user"
        ? { role: "user", content: message.text, timestamp: 0 }
        : {
            role: "assistant",
            content: [{ type: "text", text: message.text }],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: ZERO_USAGE,
            stopReason: "stop",
            timestamp: 0,
          },
    );
    // The record's input (rule K8): the last user message is the trigger, and its index is the history it follows.
    const lastUser = messages.reduce<{ input: string; historyCount: number }>((found, message, index) =>
      message.role === "user" && typeof message.content === "string" ? { input: message.content, historyCount: index } : found,
      { input: "", historyCount: 0 },
    );
    let calls = 0;
    // Each offered tool runs through `tools.run`, which keeps the gate, the call number and the receipt.
    const agentTools = (): AgentTool[] => tools === undefined ? [] : tools.offered().map((tool): AgentTool => ({
      ...tool,
      label: tool.name,
      async execute(toolCallId, params) {
        calls += 1;
        // A boundary: pi validated `params` against this tool's schema.
        const result = await tools.run({ type: "toolCall", id: toolCallId, name: tool.name, arguments: params as ToolCall["arguments"] }, calls);
        return { content: result.content, isError: result.isError, details: result.receipt === undefined ? {} : { receipt: result.receipt } };
      },
    }));
    const firstTools = agentTools();
    // The parts this turn carries, in join order, marked against the conversation's previous reading, for the owner's /context (k-ctxview-1).
    const shape = promptShape({
      system: context.system,
      tools: firstTools.length === 0 ? "" : JSON.stringify(firstTools.map(toToolDeclaration)),
      history: context.messages.slice(0, -1).map((message) => message.text),
      facts: context.facts,
    });
    const parts = reads ? markParts(shape, uses.get(conv)) : [];
    let cache: ContextUse["cache"] | undefined;
    // The first request declares its tools in the leading system message, as pi-ai folds `tools` into it.
    const system: Message = {
      role: "system",
      content: context.system,
      ...(firstTools.length === 0 ? {} : { toolsAdded: firstTools.map(toToolDeclaration) }),
      timestamp: 0,
    };

    // Per-round state, reset as each request starts.
    let round = 0;
    let startedAt = 0;
    let firstChunkMs: number | undefined;
    let textFirst: boolean | undefined;
    let roundText = "";
    let markup = markupCut();
    // The mouth's marks, over the whole turn (k-mouthroute-1); a cut turn tells no route after the cut.
    const marks = input.mouth === undefined ? undefined : mouthRoute();
    let told: Route | undefined;
    const tellRoute = (route: Route): void => {
      if (route === told || signal.aborted) return;
      told = route;
      input.mouth?.onRoute(route);
    };
    /** A delta's words with the mouth's marks taken out, the route told before the words are. */
    const unmarked = (text: string, ends = false): string => {
      if (marks === undefined) return text;
      const words = marks.push(text) + (ends ? marks.end() : "");
      if (words !== "" || marks.route() !== "none") tellRoute(marks.route());
      return words;
    };
    let full = "";
    let last: AssistantMessage | undefined;
    let toolBegun = false;
    const collector = mind === "brain" ? createTraceCollector(deps.now) : undefined;
    // In-turn tool results past the turn's start prefix, cleared step by step (k-turnclear-1).
    const tracePath = `${TURNS_DIR}/${safeConvDir(conv)}/${seq}.jsonl`;
    const clearer = mind === "brain" ? createTurnClearer({ baseMessageCount: 1 + messages.length, tracePath, overflow: deps.overflow }) : undefined;
    // The trigger sits at index `messages.length` of each request, behind the system message and the history.
    const guard = createOverflowGuard({ model, baseMessageCount: 1 + messages.length, historyEndIndex: messages.length, tracePath, overflow: deps.overflow, signal,
      onStage: (stage, fields) => deps.onStage(stage, { conv, seq, mind, round, ...fields }) });
    let toolResultChars = 0;
    // The first message no recovery has read yet: past the system message, the history and the trigger (k-activetools-1).
    let recoveredThrough = 1 + messages.length;
    // pi's steering and follow-up hooks must never reject (`types.d.ts`, getSteeringMessages): a failed take joins nothing.
    const { joined, onJoin } = input;
    const take = joined === undefined ? undefined : async (): Promise<Message[]> => {
      try {
        const taken = await joined();
        if (taken.length > 0) onJoin?.(taken.map((message) => message.seq));
        return taken.map((message): Message => ({ role: "user", content: message.tag === undefined ? message.text : `${message.tag}\n${message.text}`, timestamp: 0 }));
      } catch {
        return [];
      }
    };

    // The bridge from the loop's events to this generator: `put` resolves once the caller has taken the text.
    const queue: { text: string; taken(): void }[] = [];
    let wake: (() => void) | undefined;
    let ended = false;
    // Set once the caller stopped reading: `say` then returns at once, so no text waits for a reader
    // that is gone (E7).
    let closed = false;
    let failure: { error: unknown } | undefined;
    const say = async (text: string): Promise<void> => {
      if (text === "" || closed) return;
      full += text;
      roundText += text;
      await new Promise<void>((taken) => {
        queue.push({ text, taken });
        wake?.();
      });
    };

    const emit = async (event: AgentEvent): Promise<void> => {
      collector?.observe(event, round);
      if (event.type === "message_update") {
        const update = event.assistantMessageEvent;
        if (firstChunkMs === undefined && (update.type === "text_delta" || update.type === "thinking_delta" || update.type === "toolcall_start")) {
          firstChunkMs = deps.now() - startedAt;
        }
        if (update.type === "toolcall_start") {
          textFirst ??= false;
          if (!toolBegun) {
            toolBegun = true;
            input.onToolBegin?.();
          }
        }
        if (update.type !== "text_delta") return;
        textFirst ??= true;
        await say(unmarked(markup.push(update.delta)));
        return;
      }
      if (event.type !== "message_end" || event.message.role !== "assistant") return;
      const message = event.message;
      last = message;
      // pi sends a failed response's `message_end` before it tests the stop reason, so it is read here.
      const ok = message.stopReason !== "error" && message.stopReason !== "aborted";
      // A tool call written as text ends the round's text (d-toolmarkup-1): the tail before it that
      // only looked like a marker's start is words after all, and a cut reports what was dropped.
      if (ok && !signal.aborted) {
        await say(unmarked(markup.end(), true));
        if (markup.dropped() > 0) deps.onStage("tool_markup_dropped", { conv, seq, mind, round, chars: markup.dropped() });
      }
      // The conversation's reading for /context (k-ctxview-1): the provider's count; a round with none keeps the last reading.
      const counted = calculateContextTokens(message.usage);
      if (ok && counted > 0 && reads) {
        cache ??= { read: message.usage.cacheRead, write: message.usage.cacheWrite, uncached: message.usage.input };
        uses.set(conv, {
          at: deps.now(),
          model: `${model.provider}/${model.id}`,
          window: model.contextWindow > 0 ? model.contextWindow : undefined,
          first: cache.read + cache.write + cache.uncached,
          used: counted,
          cache,
          parts,
          history: shape.history,
        });
      }
      const toolCalls = message.content.filter((block): block is ToolCall => block.type === "toolCall");
      deps.onStage("controller_round", {
        conv,
        seq,
        mind,
        round,
        text_first: textFirst === true,
        tools: toolCalls.map((call) => call.name),
        first_chunk_ms: firstChunkMs,
        model: `${model.provider}/${model.id}`,
        output_tokens: message.usage.output,
        ...(message.durationMs === undefined ? {} : { duration_ms: message.durationMs }),
        input_tokens: message.usage.input,
        cache_read_tokens: message.usage.cacheRead,
        cache_write_tokens: message.usage.cacheWrite,
        reasoning_tokens: message.usage.reasoning ?? 0,
        ...(clearer === undefined ? {} : { tool_result_chars: toolResultChars }),
        ...(clearer === undefined || clearer.clearedLines().length === 0 ? {} : { cleared_results: clearer.clearedLines().length }),
        ...(identity === undefined ? {} : { bot: identity }),
      });
      if (ok && toolCalls.length > 0 && !signal.aborted) input.onSegmentEnd?.();
    };

    const loop = runAgentLoop(
      [messages[messages.length - 1]!],
      { messages: [system, ...messages.slice(0, -1)], tools: firstTools },
      {
        model,
        convertToLlm: (given) => given,
        toolExecution: "sequential",
        // The setting is validated by the config schema; "off" means no reasoning option, as pi-durable sends it.
        ...(choice.thinking === "off" ? {} : { reasoning: choice.thinking as ThinkingLevel }),
        onPayload: (payload, given) => splitReasoning(given, payload),
        ...(take === undefined ? {} : { getSteeringMessages: take, getFollowUpMessages: take }),
        // A `tool_search` addition reaches the next round.
        // A direct call to a deferred tool not loaded yet loads it, and its result asks for the call again (k-activetools-1).
        prepareNextTurn: (turn) => {
          const step = clearer?.prepare(turn.context.messages);
          if (step !== undefined) toolResultChars = step.totalL4Chars;
          const cleared = step?.messages ?? turn.context.messages;
          const activate = tools?.activateDeferred;
          const recovery = activate === undefined ? undefined : recoverDeferredToolResults(cleared, recoveredThrough, activate);
          recoveredThrough = cleared.length;
          const next = recovery?.messages ?? cleared;
          return { context: { ...turn.context, ...(next === turn.context.messages ? {} : { messages: next }), tools: agentTools() } };
        },
        // The early end (k-cmd-1, analysis Q3): a round that spoke and whose every call was a command
        // that took has said all there is; a refusal, a read tool or a silent round goes on.
        finishTurn: (turn) => {
          // A cut turn makes no further request, even one cut during a tool (k-turnabort-1): the tools
          // it was cut in have run, and nothing more it says has a reader.
          if (signal.aborted) return { action: "end" };
          return roundText.trim() !== "" && turn.toolResults.every((result) => {
            const receipt = receiptIn(result.details);
            return receipt === "applied" || receipt === "accepted";
          }) ? { action: "end" } : undefined;
        },
      },
      emit,
      signal,
      (given, request, options) => {
        round += 1;
        startedAt = deps.now();
        firstChunkMs = undefined;
        textFirst = undefined;
        roundText = "";
        markup = markupCut();
        const cleared = clearer?.clearedLines() ?? [];
        // One key per conversation and mind: each mind's request has its own system text and tools ahead of the history, so its own prefix (k-cachewindow-1).
        return guard.stream(request, (sent, trimmed) => {
          // Each request sent is recorded before the call, best effort (rule K8), with its tools, placeholders and emergency trims.
          recordPrompt({
            kind: `${mind === "mouth" ? "mouth" : "controller"}-${conv}${identity === undefined ? "" : `-${identity}`}`,
            model: `${model.provider}/${model.id}`,
            system: context.system,
            tools: getCurrentTools(sent.messages).map((tool) => ({ name: tool.name, description: tool.description, schema: tool.parameters })),
            input: lastUser.input,
            historyCount: lastUser.historyCount,
            ...(cleared.length === 0 ? {} : { cleared }),
            ...(trimmed.length === 0 ? {} : { trimmed }),
          }, deps.promptDir);
          return deps.models.streamSimple(given, sent, { ...options, sessionId: sessionKey(conv, mind, identity) });
        });
      },
    ).then(
      () => undefined,
      (error: unknown) => { failure = { error }; },
    ).finally(() => {
      ended = true;
      wake?.();
    });

    // The bridge's drain: one pass per text the loop emitted, not per round; pi's loop owns the rounds.
    // A caller may stop reading at the `yield` (its `for await` breaks, which closes this generator):
    // the texts it will never take are settled in the `finally`, so no `say` waits on a reader that is
    // gone. The loop then runs to its end with no reader, and its rejection is already caught above.
    let taking: { text: string; taken(): void } | undefined;
    try {
      for (;;) {
        const next = queue.shift();
        if (next !== undefined) {
          taking = next;
          yield next.text;
          taking = undefined;
          next.taken();
          continue;
        }
        if (ended) break;
        await new Promise<void>((resolve) => { wake = resolve; });
      }
    } finally {
      closed = true;
      taking?.taken();
      for (const entry of queue.splice(0)) entry.taken();
    }
    await loop;
    if (failure !== undefined) throw failure.error;
    // An aborted turn's row is intake's, written with the text the caller got (`abort`).
    if (signal.aborted) return;
    if (last?.stopReason === "error") throw new Error(last.errorMessage ?? "the model call failed");
    if (mind === "brain") deps.afterBrainTurn?.(conv);
    if (marks !== undefined) {
      tellRoute(marks.route());
      // A silent reply is still the marker to the channel, which plays nothing of it.
      if (marks.route() === "silent") {
        full = SILENT_MARKER;
        yield full;
        if (signal.aborted) return;
      }
    }
    // The pump writes the row of a joined turn: its text may belong to a newer owner message (k-voicejoin-1).
    if (joined !== undefined) return;
    // Voice rooms never play a leading [SILENT] reply (home-llm.ts, delivery.ts); only a cut report otherwise rewrites heard (d-silentheard-1).
    const traced = collector === undefined ? undefined : { conv, seq, records: collector.records };
    const summary = traced === undefined ? undefined : await saveTrace(deps.trace, traced, deps.onStage);
    await deps.journal.add({
      kind: "agent_said",
      conv,
      payload: { reply_to: seq, full, heard: (conv === "device" || conv === "page") && full.trimStart().startsWith("[SILENT]") ? "" : full, interrupted: false, mind, ...(marks === undefined ? {} : { route: marks.route() }), ...(identity === undefined ? {} : { speaker: identity }),
        // Two minds: the brain's text ends before its speech, so its row waits for delivery to settle it (k-cutwork-1).
        ...(mind === "brain" && twoMinds(conv, input.oneMind ?? deps.context.oneMind?.()) ? unspokenYet(full) : {}),
        ...(traced === undefined ? {} : { tool_calls: traced.records.length }), ...(summary === undefined ? {} : { trace: summary.relPath }) },
    });
    if (traced !== undefined) await afterTrace(deps.trace, traced, summary, deps.onStage);
  }

  return { talk, contextOf: (conv: Conv): ContextUse | undefined => uses.get(conv) };
}
