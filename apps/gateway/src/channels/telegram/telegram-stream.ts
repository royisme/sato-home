// The live feedback of a Telegram turn (k-tg-stream-1): a 👀 reaction on the owner's message while
// the turn runs, and a throttled preview of a streaming reply segment, edited in place and finalized
// with the agent's Markdown entities. A short reply that ends before the first frame is one plain
// `telegram.send`, with no edit at all. A 429 on a preview edit stops the previews of the segment;
// the final edit still runs. Near 3800 characters the segment is finalized and continues in a new
// message, so no edit ever passes Telegram's 4096 limit.
//
// Caller: `channels/telegram/telegram-chat.ts` (`streamPreview`, `ackReaction`). Seams a test replaces:
// the api and the send client (the fake Bot API server), the clock and the timers.

import type { SendTopic, Telegram } from "./telegram";
import { chunkSpans, chunkText, type createTelegramApi } from "./telegram-api";
import { editFormatted } from "./telegram-edit";
import { chunkFormatted, formatMarkdown, type FormattedText } from "./telegram-format";

/** The first preview waits this long after the first delta, unless enough text came first. */
export const STREAM_FIRST_FRAME_MS = 800;
/** This many non-blank characters show the first preview at once. */
export const STREAM_FIRST_FRAME_CHARS = 40;
/** At most one preview edit per interval: Telegram rate-limits edits of one chat. */
export const STREAM_EDIT_INTERVAL_MS = 1200;
/** A segment this long is finalized and continues in a new message, below the 4096 limit. */
export const STREAM_ROLLOVER_CHARS = 3800;
/** The mark at the end of a preview that says more text is coming. */
export const STREAM_CURSOR = " ▍";
/** The reaction that says the owner's message is being worked on. */
export const ACK_REACTION_EMOJI = "👀";

type Api = Pick<ReturnType<typeof createTelegramApi>, "call">;
type OnStage = (stage: string, fields?: Record<string, unknown>) => void;

/** Sets the 👀 reaction without waiting; the returned `clear` removes it once. Never throws. */
export function startReactionAck(deps: { api: Api; chatId: number; messageId: number; onStage?: OnStage }): () => void {
  const { api, chatId, messageId } = deps;
  if (!Number.isFinite(messageId) || messageId <= 0) return () => {};
  const react = (reaction: object[]) => api.call("setMessageReaction", { chat_id: chatId, message_id: messageId, reaction });
  void react([{ type: "emoji", emoji: ACK_REACTION_EMOJI }]).then(
    (result) => { if (!result.ok) deps.onStage?.("telegram_reaction_failed", { reason: result.reason }); },
    () => deps.onStage?.("telegram_reaction_failed", { reason: "threw" }),
  );
  let cleared = false;
  return () => {
    if (cleared) return;
    cleared = true;
    void react([]).catch(() => undefined);
  };
}

export type StreamSegmentDeps = {
  api: Api;
  chatId: number;
  telegram: Telegram;
  replyTo: number;
  topic?: SendTopic;
  now: () => number;
  setTimer: (callback: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
  onStage?: OnStage;
  /** The previous segment's delivery: this segment's sends wait for it, so the phone sees them in order. */
  after?: Promise<unknown>;
};

export type StreamSegment = {
  push(delta: string): void;
  /** A failed attempt: its unsent text goes; a live preview stays, and the retry edits it. */
  reset(): void;
  /** `/stop`: nothing more is sent or edited. */
  stop(): void;
  /** The segment's final text: every message id of the segment, in order. */
  finish(finalText: string): Promise<number[]>;
};

export function createStreamSegment(deps: StreamSegmentDeps): StreamSegment {
  const { api, chatId, telegram, replyTo, now } = deps;
  const inTopic = deps.topic === undefined ? {} : { topic: deps.topic };
  let buffer = "";
  let liveId: number | undefined;
  /** The ids of messages already finalized by a rollover. */
  const sentIds: number[] = [];
  let lastEditAt = 0;
  let shown = "";
  let timer: unknown;
  let framing = false;
  let rateLimited = false;
  let stopped = false;
  /** A rollover happened: the final text then still holds what already went out. */
  let rolled = false;
  /** `finish` was called: no preview frame runs after it. */
  let closed = false;
  /** Rollovers queued and not run yet: a frame then would show the rest in the message being finalized. */
  let rolling = 0;
  /** Every send and edit, chained, so two never race out of order. */
  let chain: Promise<unknown> = deps.after?.catch(() => undefined) ?? Promise.resolve();
  const enqueue = <T>(op: () => Promise<T>): Promise<T> => {
    const mine = chain.then(op);
    chain = mine.catch(() => undefined);
    return mine;
  };
  const cancelTimer = () => {
    if (timer !== undefined) deps.clearTimer(timer);
    timer = undefined;
  };

  /** One preview frame of the buffer as it is when the frame runs. */
  const frame = () => {
    timer = undefined;
    if (framing || stopped || rateLimited) return;
    framing = true;
    void enqueue(async () => {
      const text = buffer.trimEnd();
      if (stopped || closed || rateLimited || rolling > 0 || text.trim() === "" || text === shown) return;
      if (liveId === undefined) {
        const result = await telegram.send(text + STREAM_CURSOR, { replyTo, ...inTopic });
        if (result.ok) liveId = result.messageIds[0];
      } else {
        const result = await api.call("editMessageText", { chat_id: chatId, message_id: liveId, text: text + STREAM_CURSOR });
        if (!result.ok && result.status === 429) {
          rateLimited = true;
          cancelTimer();
          deps.onStage?.("telegram_stream_rate_limited", { retry_after_s: result.retryAfterS });
        }
      }
      shown = text;
      lastEditAt = now();
    }).finally(() => {
      framing = false;
      if (buffer.trimEnd() !== shown) schedule();
    });
  };

  const schedule = () => {
    if (stopped || closed || rateLimited || framing || timer !== undefined) return;
    if (liveId === undefined) {
      if (buffer.trim().length >= STREAM_FIRST_FRAME_CHARS) frame();
      else timer = deps.setTimer(frame, STREAM_FIRST_FRAME_MS);
      return;
    }
    const wait = STREAM_EDIT_INTERVAL_MS - (now() - lastEditAt);
    if (wait <= 0) frame();
    else timer = deps.setTimer(frame, wait);
  };

  /** The text as final messages: the live preview edited in place, the rest sent after it. */
  const finalize = async (text: string): Promise<number[]> => {
    const live = liveId;
    liveId = undefined;
    shown = "";
    if (live === undefined) {
      const result = await telegram.send(text, { markdown: true, replyTo, ...inTopic });
      return result.ok ? result.messageIds : [];
    }
    let chunks: FormattedText[];
    try {
      chunks = chunkFormatted(formatMarkdown(text));
    } catch {
      // Do not log parser errors: they may quote the agent's text (k-tgrich-1).
      deps.onStage?.("telegram_format_fallback", { reason: "format_failed" });
      chunks = chunkText(text).map((plain) => ({ text: plain, entities: [] }));
    }
    const ids: number[] = [];
    const [first, ...rest] = chunks;
    const edited = await editFormatted(api, { chat_id: chatId, message_id: live, text: first!.text }, first!.entities, deps.onStage);
    if (edited.ok) ids.push(live);
    else {
      const result = await telegram.send(first!.text, { entities: first!.entities, replyTo, ...inTopic });
      if (result.ok) ids.push(...result.messageIds);
    }
    for (const chunk of rest) {
      const result = await telegram.send(chunk.text, { entities: chunk.entities, ...inTopic });
      if (result.ok) ids.push(...result.messageIds);
    }
    return ids;
  };

  return {
    push(delta) {
      if (stopped) return;
      buffer += delta;
      if (buffer.length >= STREAM_ROLLOVER_CHARS) {
        // A safe break: the last line break before the limit, never inside a surrogate pair.
        const [head, next] = chunkSpans(buffer, STREAM_ROLLOVER_CHARS);
        if (next !== undefined) {
          const done = buffer.slice(head!.start, head!.end);
          buffer = buffer.slice(next.start);
          rolled = true;
          rolling += 1;
          cancelTimer();
          void enqueue(async () => {
            if (stopped || done.trim() === "") return;
            sentIds.push(...(await finalize(done)));
          }).finally(() => { rolling -= 1; });
        }
      }
      schedule();
    },
    reset() {
      cancelTimer();
      buffer = "";
    },
    stop() {
      stopped = true;
      cancelTimer();
    },
    async finish(finalText) {
      closed = true;
      cancelTimer();
      return enqueue(async () => {
        // After a rollover only the buffer is left to send.
        const rest = rolled ? buffer.trim() : finalText;
        if (stopped || rest.trim() === "") return [...sentIds];
        return [...sentIds, ...(await finalize(rest))];
      }).catch(() => [...sentIds]);
    },
  };
}
