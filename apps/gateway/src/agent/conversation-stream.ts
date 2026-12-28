// Reading one submission as deltas: live partials, then each committed entry's remainder as its
// assistant message ends in a tool call or settles the turn.
//
// Called by `conversation.ts` (`submit`, `announce`, the rotation's handoff turn); it calls
// nothing in this directory. `conversation-entries.ts` reuses `Root` and `entryText` from here.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { EntryRecord, Harness, LiveState, Submission } from "@earendil-works/pi-durable";

const context = BACKGROUND_CONTEXT;

/** How one run ended: `done`, or `unanswered` with Pi's settlement reason (`aborted`, `reset`, `model_error`, ...). */
export type TurnEnd = { status: "done" } | { status: "unanswered"; reason: string };

/** The deltas of one turn, plus how the run ended; `ended` resolves once the stream is closed and never rejects. */
export type TurnStream = AsyncIterable<string> & { ended: Promise<TurnEnd> };

/** The harness root one conversation runs on; `conversation-entries.ts` scans entries on it too. */
export type Root = Awaited<ReturnType<Harness["root"]>>;

const textOf = (content: readonly unknown[] | undefined): string => {
  if (content === undefined) return "";
  let out = "";
  for (const block of content as { type?: string; text?: unknown }[]) {
    if (block?.type === "text" && typeof block.text === "string") out += block.text;
  }
  return out;
};

const liveOf = (docs: Readonly<Record<string, unknown>>): LiveState | undefined =>
  docs["pi.live"] as LiveState | undefined;

const partialText = (live: LiveState | undefined): string => {
  const message = live?.generation?.message as { content?: readonly unknown[] } | undefined;
  return textOf(message?.content);
};

/** The text of one committed entry's model message; `conversation-entries.ts` reads entries with it. */
export const entryText = (entry: EntryRecord): string => {
  const message = entry.model?.[0] as { content?: unknown } | undefined;
  if (message === undefined) return "";
  if (typeof message.content === "string") return message.content;
  return textOf(message.content as readonly unknown[]);
};

/** Settling `unanswered` for these reasons means the model failed; any other reason is a barge-in or a cut-off. */
const modelFailures = new Set(["model_error", "no_model"]);

const detailText = (detail: unknown): string => {
  if (typeof detail === "string") return detail;
  return detail === undefined ? "" : JSON.stringify(detail);
};

/** The failure text of one submission: a `no_model` settlement carries none, `pi.live.runFailure` does. */
const failureDetail = (live: LiveState | undefined, id: Submission["id"]): string => {
  const runFailure = live?.runFailure;
  if (runFailure === undefined || !runFailure.inputs.includes(id)) return "";
  return detailText(runFailure.detail);
};

/** The committed live doc, read after a settlement committed its `runFailure`. */
const readLive = async (root: Root): Promise<LiveState | undefined> => {
  const view = await root.watch(context);
  try {
    return liveOf(view.value.docs);
  } finally {
    await view.stop();
  }
};

/** The characters of the committed final entry that no streamed partial carried. */
export const finalRemainder = (finalText: string, emitted: string): string =>
  finalText.startsWith(emitted) ? finalText.slice(emitted.length) : finalText;

/** Where the model stopped speaking to call a tool, in the delta buffer's own order (d-seg-1). */
const SEGMENT_END = Symbol("segment-end");

/**
 * Deltas of one submission: the live partial while the model generates, then the final-entry
 * remainder once it commits. An aborted turn just ends; the caller keeps whatever it heard. A
 * model failure throws the error text instead, so it cannot pass for a barge-in. `ended` says
 * how the run ended, so a background turn can tell a cut-off from a finished reply (d-abort-1).
 */
export function stream(
  root: Root,
  admit: () => Promise<Submission>,
  /** Called once the run has ended and its stream is closed, whatever the outcome. */
  onEnd?: () => void,
  /**
   * Called where one assistant message ends and a tool round begins, after every earlier delta was
   * yielded and before any later one (d-seg-1).
   */
  onSegmentEnd?: () => void,
): TurnStream {
  const buffer: (string | typeof SEGMENT_END)[] = [];
  const waiters: (() => void)[] = [];
  let done = false;
  let failure: unknown;
  let end: TurnEnd = { status: "unanswered", reason: "error" };
  let settle: (value: TurnEnd) => void = () => undefined;
  const ended = new Promise<TurnEnd>((resolve) => {
    settle = resolve;
  });

  const wake = () => waiters.shift()?.();
  /** Text emitted since the last segment end: a tool round with none before it starts no segment. */
  let unspoken = false;
  const emit = (text: string) => {
    if (text === "") return;
    buffer.push(text);
    unspoken = true;
    wake();
  };
  /** One mark per tool round, in the buffer after the text it follows; nothing when no text waits. */
  const segmentEnd = () => {
    if (!unspoken) return;
    unspoken = false;
    buffer.push(SEGMENT_END);
    wake();
  };
  const close = () => {
    done = true;
    while (waiters.length > 0) waiters.shift()?.();
  };

  void (async () => {
    const watch = await root.watch(context);
    let emitted = "";
    let mine: Submission["id"] | undefined;
    let handledCallId: string | undefined;
    let handling = Promise.resolve();
    watch.start((call) => {
      handling = handling.then(async () => {
        if (call.kind !== "value" || mine === undefined) return;
        const live = liveOf(call.value.docs);
        // A queued input must not replay the reply of the run that is still busy.
        if (live?.run?.inputs.includes(mine) !== true) return;
        if (live.tools !== undefined && live.tools.length > 0) {
          const callId = live.tools[0]?.callId;
          if (callId === undefined || callId === handledCallId) return;
          // A throttled partial can lack the committed tail; the tool call identifies its entry (d-fold-1).
          const page = await root.entries({ order: "descending" }, 10, undefined, context);
          const answer = page.items.find((entry) =>
            entry.model?.some((message) =>
              message.role === "assistant" &&
              message.content.some((block) => block.type === "toolCall" && block.id === callId)));
          if (answer !== undefined) emit(finalRemainder(entryText(answer), emitted));
          // The next partial belongs to a new message and starts from its own beginning.
          emitted = "";
          segmentEnd();
          handledCallId = callId;
          return;
        }
        const text = partialText(live);
        // The live document clears its partial on commit; that empty value must not reset what was read.
        if (text === "" || text === emitted) return;
        emit(text.startsWith(emitted) ? text.slice(emitted.length) : text);
        emitted = text;
      });
      return handling;
    });
    try {
      const submission = await admit();
      mine = submission.id;
      const settled = await submission.wait(context);
      await handling;
      end = settled.status === "done" ? { status: "done" } : { status: "unanswered", reason: settled.reason };
      if (settled.status === "done") {
        const page = await root.entries({ order: "descending" }, 5, undefined, context);
        const answer = page.items.find((entry) => entry.id === settled.answer);
        emit(finalRemainder(answer === undefined ? "" : entryText(answer), emitted));
      } else if (modelFailures.has(settled.reason)) {
        const detail =
          detailText(settled.detail) || failureDetail(await readLive(root), submission.id);
        failure = new Error(detail === "" ? `the model failed: ${settled.reason}` : detail);
      }
    } catch (error) {
      failure = error;
    } finally {
      await watch.stop();
      close();
      onEnd?.();
      settle(end);
    }
  })();

  return {
    ended,
    async *[Symbol.asyncIterator]() {
      while (true) {
        const item = buffer.shift();
        if (item === SEGMENT_END) {
          onSegmentEnd?.();
          continue;
        }
        if (item !== undefined) {
          yield item;
          continue;
        }
        if (done) {
          if (failure !== undefined) throw failure;
          return;
        }
        await new Promise<void>((resolve) => waiters.push(resolve));
      }
    },
  };
}
