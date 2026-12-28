// Emergency context trimming for one model request (k-context-overflow-1). A foreground turn's request can outgrow the
// model's window (a giant log, a large tool output, a long history). Two guards keep the turn alive without running any
// tool again: a preflight that trims a request estimated past 95% of the model's input budget before it is sent, and one
// retry of a single `streamSimple` call that the provider refused for its context length before any output reached the
// loop. Trimming never touches system messages (tool declarations), user messages after the history (the trigger and
// joined words), assistant messages (tool calls, thinking and signatures) or the call/result pairing; it works on the
// request only, so the loop's context and the journal keep everything. A request that cannot be shrunk, or whose retry
// overflows again, fails with `ContextOverflowError`, which intake and the voice pump never run again as a whole turn,
// because the turn's tools have already run.
//
// Caller: controller/turn.ts (`createOverflowGuard` around the round's `streamSimple`); coordinator/intake.ts and
// coordinator/voice-join.ts read `isTerminalOverflow`. A test gives `send` a scripted stream; nothing else is replaced.

import type { Api, AssistantMessage, AssistantMessageEvent, AssistantMessageEventStream, Message, Model, TranscriptContext } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { OverflowStore } from "../agent/overflow-store";
import { CLEAR_KEEP_RECENT, clearedLine, saveWhole, textChars, withText, type ToolResult } from "./turn-clear";

/** The share of the model's input budget past which a request is trimmed before it is sent. */
export const HARD_LINE_RATIO = 0.95;
/** Output tokens kept free of the window at most, whatever the model's own output limit. */
const RESERVE_OUTPUT_MAX = 8_192;
/** Tokens counted for one image block, whose base64 bytes are not text the model reads. */
const IMAGE_TOKENS = 1_600;
/** An older tool result at or below this many characters is left whole by level 1. */
const LEVEL1_MIN_CHARS = 200;
/** The share of the failed request's estimate a retry trims to. */
const RETRY_RATIO = 0.7;
/** The head every cleared placeholder starts with (controller/turn-clear.ts `clearedLine`). */
const PLACEHOLDER_HEAD = "[cleared tool result:";
/** The head of a `summary` history message (controller/context.ts `summaryLabel`), which level 3 keeps. */
const SUMMARY_HEAD = "[summary]";

/** Han, kana and Hangul: about one token per character. Must not match Latin letters, digits or ASCII punctuation. */
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
/** A path inside the overflow store's directory named in a result. Must not match the bare word ".overflow" with no path after it. */
const OVERFLOW_PATH = /[^\s,\]"'()]*\.overflow\/[^\s,\]"'()]+/;
/**
 * A provider's refusal for the request's length. Must not match a rate limit (429), auth (401/403), a server error
 * (500/502/503), a timeout or a network error; `NOT_OVERFLOW` vetoes a rate-limit text that names tokens.
 */
const OVERFLOW = /context[_ ]length[_ ]exceeded|context window|maximum context length|prompt is too long|too many tokens|input token count|exceeds the maximum number of tokens|request entity too large|\b413\b/i;
/** Rate-limit and quota wording, which is never an overflow. Must not match "context window" or "prompt is too long". */
const NOT_OVERFLOW = /\b429\b|rate.?limit|too many requests|quota|resource.?exhausted|per minute/i;

/** The usage of a message the host builds, which counts nothing. */
export const ZERO_USAGE: AssistantMessage["usage"] = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** A request that stays past the model's window after trimming: terminal, never run again as a whole turn. */
export class ContextOverflowError extends Error {
  constructor(cause: string) {
    super(`context overflow: ${cause}`);
    this.name = "ContextOverflowError";
  }
}

export const isTerminalOverflow = (error: unknown): boolean => error instanceof ContextOverflowError;

/** The text of an error, a thrown value or a failed assistant message. */
const errorText = (error: unknown): string => {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null && "errorMessage" in error && typeof error.errorMessage === "string") return error.errorMessage;
  return String(error);
};

export const isContextOverflowError = (error: unknown): boolean => {
  const text = errorText(error);
  return OVERFLOW.test(text) && !NOT_OVERFLOW.test(text);
};

const textTokens = (text: string): number => {
  const cjk = text.match(CJK)?.length ?? 0;
  return cjk + Math.ceil((text.length - cjk) / 3);
};

const blockTokens = (block: unknown): number => {
  if (typeof block !== "object" || block === null || !("type" in block)) return 0;
  if (block.type === "image") return IMAGE_TOKENS;
  if (block.type === "text" && "text" in block && typeof block.text === "string") return textTokens(block.text);
  if (block.type === "thinking" && "thinking" in block && typeof block.thinking === "string") return textTokens(block.thinking);
  return textTokens(JSON.stringify(block));
};

/** One message's estimated tokens: CJK characters one each, other characters a third, a system message's tool declarations by their JSON. */
export const messageTokens = (message: Message): number => {
  const tools = message.role === "system" ? textTokens(JSON.stringify([message.toolsAdded ?? [], message.toolsRemoved ?? []])) : 0;
  const content: unknown = message.content;
  return 4 + tools + (typeof content === "string" ? textTokens(content) : Array.isArray(content) ? content.reduce((sum: number, block) => sum + blockTokens(block), 0) : 0);
};

export const estimateRequestTokens = (messages: readonly Message[]): number => messages.reduce((sum, message) => sum + messageTokens(message), 0);

/** The input budget past which a request is trimmed first: 95% of the window less the reserved output; none for a model with no window. */
export const hardLimitTokens = (model: Pick<Model<Api>, "contextWindow" | "maxTokens">): number | undefined => {
  if (!(model.contextWindow > 0)) return undefined;
  const reserve = Math.min(model.maxTokens > 0 ? model.maxTokens : RESERVE_OUTPUT_MAX, RESERVE_OUTPUT_MAX, Math.floor(model.contextWindow * 0.1));
  return Math.floor(Math.max(1024, model.contextWindow - reserve) * HARD_LINE_RATIO);
};

export type OverflowTrimOptions = {
  /** The request's message count at the turn's start: the system message, the history and the trigger. */
  baseMessageCount: number;
  /** The turn's trace file, named in each placeholder as turn-clear names it. */
  tracePath: string;
  /** Where a cleared result's whole text is saved; absent: the placeholder names the trace only. */
  overflow?: OverflowStore;
  /** Tool call id -> the file its result was saved to, so a result trimmed on every round is saved once. */
  saved?: Map<string, string>;
  /** The trigger's index: the history is `[1, historyEndIndex)`. */
  historyEndIndex: number;
  targetTokens: number;
};

/** The one user message that stands for the history lines level 3 left out. */
const historyMarker = (count: number): string =>
  `[history] Earlier lines (${count} messages) were omitted from this request due to context size. The original lines remain in the conversation journal and can be read with conversation_read.`;

export type OverflowTrim = { messages: Message[]; trimmed: boolean; level: 0 | 1 | 2 | 3; omitted: string[] };

/** Trims a copy of `given` toward `targetTokens` in three deterministic levels; `omitted` lists each placeholder and the history marker. */
export function trimForOverflow(given: readonly Message[], options: OverflowTrimOptions): OverflowTrim {
  const messages = [...given];
  const sizes = messages.map(messageTokens);
  let total = sizes.reduce((sum, size) => sum + size, 0);
  let level: OverflowTrim["level"] = 0;
  const omitted: string[] = [];
  const over = () => total > options.targetTokens;
  const l4 = messages.flatMap((message, index) => (index >= options.baseMessageCount && message.role === "toolResult" ? [index] : []));
  const older = Math.max(0, l4.length - CLEAR_KEEP_RECENT);
  const clear = (index: number): boolean => {
    // A boundary: `l4` holds only toolResult indexes.
    const message = messages[index] as ToolResult;
    const text = message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
    if (text.startsWith(PLACEHOLDER_HEAD)) return false;
    const known = OVERFLOW_PATH.exec(text)?.[0] ?? options.saved?.get(message.toolCallId);
    const file = known ?? saveWhole(options.overflow, message);
    if (file !== undefined) options.saved?.set(message.toolCallId, file);
    const line = clearedLine(message, textChars(message), options.tracePath, file);
    messages[index] = withText(message, line);
    const size = messageTokens(messages[index]!);
    total += size - sizes[index]!;
    sizes[index] = size;
    omitted.push(line);
    return true;
  };
  // Level 1: every older large result, past the clearer's minimum savings.
  if (over()) for (const index of l4.slice(0, older)) if (textChars(messages[index] as ToolResult) > LEVEL1_MIN_CHARS && clear(index)) level = 1;
  // Level 2: the newest results, oldest first, only while still over.
  for (const index of l4.slice(older)) if (over() && clear(index)) level = 2;
  // Level 3: the oldest history lines, keeping a leading summary, replaced by one marker whose size is counted up front.
  const markerTokens = messageTokens({ role: "user", content: historyMarker(Number.MAX_SAFE_INTEGER), timestamp: 0 });
  const first = messages[1]?.role === "user" && typeof messages[1].content === "string" && messages[1].content.startsWith(SUMMARY_HEAD) ? 2 : 1;
  let cut = first;
  while (total + markerTokens > options.targetTokens && cut < Math.min(options.historyEndIndex, messages.length) && messages[cut]!.role !== "system") {
    total -= sizes[cut]!;
    cut += 1;
  }
  if (cut > first) {
    const marker = historyMarker(cut - first);
    messages.splice(first, cut - first, { role: "user", content: marker, timestamp: 0 });
    level = 3;
    omitted.push(marker);
  }
  return { messages, trimmed: omitted.length > 0, level, omitted };
}

/** The events after which a response has reached the loop; before one, a failure can still be retried. */
const OUTPUT = new Set<AssistantMessageEvent["type"]>(["text_delta", "thinking_delta", "toolcall_start", "done"]);

export type OverflowGuardOptions = Omit<OverflowTrimOptions, "targetTokens" | "saved"> & {
  model: Pick<Model<Api>, "api" | "provider" | "id" | "contextWindow" | "maxTokens">;
  signal: AbortSignal;
  /** `context_overflow_preflight` or `context_overflow_retry`, with `level` and the estimate `tokens`. */
  onStage(stage: string, fields: Record<string, unknown>): void;
};

/** Sends one request: `trimmed` is what this request left out, for the prompt record (rule K8). */
export type OverflowSend = (context: TranscriptContext, trimmed: readonly string[]) => AssistantMessageEventStream | Promise<AssistantMessageEventStream>;

export function createOverflowGuard(options: OverflowGuardOptions) {
  const hard = hardLimitTokens(options.model);
  const saved = new Map<string, string>();
  /** Set by a retry: later rounds of the turn trim to the same budget before sending. */
  let ceiling: number | undefined;

  const failedMessage = (error: unknown): AssistantMessage => ({
    role: "assistant", content: [], api: options.model.api, provider: options.model.provider, model: options.model.id,
    usage: ZERO_USAGE, stopReason: "error", errorMessage: errorText(error), timestamp: Date.now(),
  });

  /** One request: resolves once output began or the response ended; an overflow before output retries once from `request`. */
  async function open(request: TranscriptContext, context: TranscriptContext, trimmed: readonly string[], send: OverflowSend, retried: boolean): Promise<AssistantMessageEventStream> {
    const overflowed = (error: unknown) => !options.signal.aborted && isContextOverflowError(error);
    const again = (error: unknown): Promise<AssistantMessageEventStream> => {
      if (retried) throw new ContextOverflowError(errorText(error));
      const tokens = estimateRequestTokens(context.messages);
      const target = Math.min(hard ?? Number.POSITIVE_INFINITY, Math.floor(tokens * RETRY_RATIO));
      const cut = trimForOverflow(request.messages, { ...options, saved, targetTokens: target });
      if (!cut.trimmed) throw new ContextOverflowError(errorText(error));
      ceiling = target;
      options.onStage("context_overflow_retry", { level: cut.level, tokens });
      return open(request, { ...request, messages: cut.messages }, cut.omitted, send, true);
    };
    let source: AssistantMessageEventStream;
    try {
      source = await send(context, trimmed);
    } catch (error) {
      if (overflowed(error)) return again(error);
      throw error;
    }
    const events = source[Symbol.asyncIterator]();
    const held: AssistantMessageEvent[] = [];
    const out = createAssistantMessageEventStream();
    for (;;) {
      let step: IteratorResult<AssistantMessageEvent>;
      try {
        step = await events.next();
      } catch (error) {
        if (overflowed(error)) return again(error);
        throw error;
      }
      if (step.done) {
        for (const event of held) out.push(event);
        out.end(await source.result());
        return out;
      }
      const event = step.value;
      if (event.type === "error" && overflowed(event.error)) return again(event.error);
      held.push(event);
      if (OUTPUT.has(event.type) || event.type === "error") break;
    }
    for (const event of held) out.push(event);
    // The rest passes through; a stream that throws after output ends as a failed response, as pi-ai's own streams do.
    void (async () => {
      try {
        for (let step = await events.next(); !step.done; step = await events.next()) out.push(step.value);
        out.end(await source.result());
      } catch (error) {
        const message = failedMessage(error);
        out.push({ type: "error", reason: "error", error: message });
        out.end(message);
      }
    })().catch(() => out.end());
    return out;
  }

  /** The round's request, trimmed first when past the budget, sent through `send`, and retried once on an early overflow. */
  async function stream(request: TranscriptContext, send: OverflowSend): Promise<AssistantMessageEventStream> {
    const limit = Math.min(hard ?? Number.POSITIVE_INFINITY, ceiling ?? Number.POSITIVE_INFINITY);
    const tokens = Number.isFinite(limit) ? estimateRequestTokens(request.messages) : 0;
    const cut = tokens > limit ? trimForOverflow(request.messages, { ...options, saved, targetTokens: limit }) : undefined;
    if (cut?.trimmed === true) options.onStage("context_overflow_preflight", { level: cut.level, tokens });
    const context = cut?.trimmed === true ? { ...request, messages: cut.messages } : request;
    return open(request, context, cut?.trimmed === true ? cut.omitted : [], send, false);
  }

  return { stream };
}
