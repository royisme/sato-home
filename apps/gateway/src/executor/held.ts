// The stand-in handle of a question held over a restart (k-askhold-1). After a restart, a task
// whose one open tool call is ask_owner keeps waiting with no executor process: this handle takes
// the dead executor's place in the `handles` map, so a tap, the owner's words, the question's
// clock, a steer and a cancel reach it on the paths they use today. The first of them that
// settles the question calls `start` once, which resumes the stored session with the question's
// result; from then on every call goes to the real handle.
// Caller: agent/recover.ts. A test passes its own `start`; nothing here spawns a process.

import type { TaskEvent, TaskHandle } from "./types";

/** The result a cancel before the start ends the stand-in's own stream with. */
const CANCELLED_TEXT = "cancelled while waiting for the owner's answer";

const failedResult = (text: string): TaskEvent => ({ type: "result", ok: false, text, costUsd: 0 });

/** What the stand-in's stream becomes: the real handle's events, or one result that ends it. */
type Settled = { handle: TaskHandle } | { end: TaskEvent };

/**
 * A handle that holds one open question until it is settled. `start` runs at most once: on an
 * answer to the held request, an interrupt steer with text, or the clock's `choose(undefined)`.
 * Async calls made while its promise is open wait for it; sync calls do nothing until it resolves.
 */
export function holdQuestion(
  held: { requestId: string; sessionId: string },
  start: (answer: string | undefined) => Promise<TaskHandle>,
): TaskHandle {
  /** Set by the start: the real handle once `start` resolves, or undefined when it rejects. */
  let ready: Promise<TaskHandle | undefined> | undefined;
  let real: TaskHandle | undefined;
  /** A cancel came before the start: the stream has its one result and nothing starts any more. */
  let ended = false;
  let settle!: (next: Settled) => void;
  const settled = new Promise<Settled>((resolve) => {
    settle = resolve;
  });

  const begin = (answer: string | undefined): void => {
    ready = start(answer).then(
      (handle) => {
        real = handle;
        settle({ handle });
        return handle;
      },
      (error: unknown) => {
        settle({ end: failedResult(error instanceof Error ? error.message : String(error)) });
        return undefined;
      },
    );
  };

  return {
    events: {
      async *[Symbol.asyncIterator]() {
        const next = await settled;
        if ("end" in next) {
          yield next.end;
          return;
        }
        yield* next.handle.events;
      },
    },
    steer: async (text, mode) => {
      if (ready === undefined) {
        // An append steer is a stored `steer` event already, and the first prompt carries it.
        if (!ended && mode === "interrupt" && text !== "") begin(undefined);
        return;
      }
      await (await ready)?.steer(text, mode);
    },
    continueWith: async (text) => {
      if (ready === undefined) return;
      await (await ready)?.continueWith?.(text);
    },
    cancel: async () => {
      if (ready === undefined) {
        // The driver calls cancel once more in its `finally`: a second one finds the stream ended.
        if (ended) return;
        ended = true;
        settle({ end: failedResult(CANCELLED_TEXT) });
        return;
      }
      await (await ready)?.cancel();
    },
    answer: (requestId, decision) => real?.answer(requestId, decision),
    choose: (requestId, value) => {
      if (ready === undefined) {
        if (ended || requestId !== held.requestId || value === "") return false;
        begin(value);
        return true;
      }
      return real?.choose?.(requestId, value) ?? false;
    },
    reply: (requestId, text) => real?.reply?.(requestId, text),
    get held() {
      return ready === undefined;
    },
    get sessionId() {
      return real === undefined ? held.sessionId : real.sessionId;
    },
    get live() {
      return real?.live;
    },
  };
}
