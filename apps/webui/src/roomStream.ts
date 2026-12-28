// One open room's live stream (k-pageview-1): one `EventSource` on
// `/api/conversations/stream?conv=<conv>&after=<seq>&token=<token>`, with the newest seq the page
// holds as `after`. Its `line`, `partial` and `idle` events go to the chat store; an `idle` whose `reason`
// is `reset` ends no turn, so it runs none of the turn-end work (k-webuiledger-1). On `error` it
// closes the source and opens a new one after 2 s with `after` read again at that moment, because
// EventSource's own retry would reuse the stale `after` and replay lines. It closes when the room
// changes or the view unmounts; the returned function does that, timers included, so a StrictMode
// remount leaves one open source.
//
// Callers: `App.tsx` opens one per open room after the room's first `lines` read. A test passes
// a fake `EventSource` factory and fake timers.
import { streamUrl } from "./api";
import { isLine } from "./api-validate";
import type { ChatStore } from "./chatStore";
import { idleOutcome } from "./roomLedger";

/** The slice of `EventSource` this uses. */
export type EventSourceLike = {
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void;
  close(): void;
};

export type RoomStreamDeps = {
  store: ChatStore;
  token: () => string;
  /** The browser builds `new EventSource(url)`; a test passes a fake. */
  createSource: (url: string) => EventSourceLike;
  setTimer: (run: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer: (timer: ReturnType<typeof setTimeout>) => void;
  /** Called after each `idle`, so the page reads the list and the attention again. */
  onIdle: () => void;
  /** Called, coalesced, after `attention_changed`: a request somewhere was created, ended or changed its delivery. */
  onAttention: () => void;
};

/** How long after an `error` the stream opens again. */
export const RETRY_MS = 2_000;

/** How long `attention_changed` frames are gathered into one read; a burst of commits is one refresh (evo-a2). */
export const ATTENTION_DEBOUNCE_MS = 250;

/** How long a partial reply stays after `idle` when no `agent_said` line replaces it. */
export const PARTIAL_MS = 3_000;

/** An event's JSON data when `is` accepts it, else undefined (also when it is not JSON). */
function dataOf<T>(event: { data?: unknown }, is: (value: unknown) => value is T): T | undefined {
  if (typeof event.data !== "string") return undefined;
  try {
    const data = JSON.parse(event.data);
    return is(data) ? data : undefined;
  } catch {
    return undefined; // a frame the page cannot read is skipped, as an unknown message is
  }
}

/** A `partial` event: its text so far, and who writes it (k-bot-1), when the event names one. */
const hasText = (value: unknown): value is { text: string; speaker?: string } =>
  typeof value === "object" &&
  value !== null &&
  "text" in value &&
  typeof value.text === "string" &&
  (!("speaker" in value) || typeof value.speaker === "string");

const isFrame = (value: unknown): value is object => typeof value === "object" && value !== null;

/** Opens the room's stream; the returned function closes it and cancels its timers. */
export function openRoomStream(deps: RoomStreamDeps, conv: string): () => void {
  let source: EventSourceLike | null = null;
  let closed = false;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const later = (run: () => void, ms: number) => {
    const timer = deps.setTimer(() => {
      timers.delete(timer);
      if (!closed) run();
    }, ms);
    timers.add(timer);
  };
  let attentionDue = false;
  const newestSeq = (): number => deps.store.getState().rooms[conv]?.lines.at(-1)?.seq ?? 0;

  const open = () => {
    const current = deps.createSource(streamUrl(deps.token(), conv, newestSeq()));
    source = current;
    deps.store.getState().streamOpened(conv);
    current.addEventListener("line", (event) => {
      const line = dataOf(event, isLine);
      if (line !== undefined) deps.store.getState().addLine(conv, line);
    });
    current.addEventListener("partial", (event) => {
      const partial = dataOf(event, hasText);
      if (partial !== undefined) deps.store.getState().setPartial(conv, partial.text, partial.speaker);
    });
    current.addEventListener("idle", (event) => {
      // A frame the page cannot read still ends the turn, as it did before frames carried a reason.
      const outcome = idleOutcome(dataOf(event, isFrame)) ?? { complete: true, failed: false };
      if (!outcome.complete) return;
      deps.store.getState().idle(conv, outcome.failed);
      const idles = deps.store.getState().rooms[conv]?.idles ?? 0;
      later(() => deps.store.getState().expirePartial(conv, idles), PARTIAL_MS);
      deps.onIdle();
    });
    // The frame carries nothing (`{}`): it only says the attention is stale, so the page reads it again.
    current.addEventListener("attention_changed", () => {
      if (attentionDue) return;
      attentionDue = true;
      later(() => {
        attentionDue = false;
        deps.onAttention();
      }, ATTENTION_DEBOUNCE_MS);
    });
    current.addEventListener("error", () => {
      if (source !== current) return;
      current.close();
      source = null;
      deps.store.getState().streamClosed(conv);
      later(open, RETRY_MS);
    });
  };

  open();
  return () => {
    closed = true;
    for (const timer of timers) deps.clearTimer(timer);
    timers.clear();
    source?.close();
    source = null;
    deps.store.getState().streamClosed(conv);
  };
}
