// On voice with one mind (k-voicejoin-1), one pump per conversation runs the owner turns: a turn's
// text belongs to the newest owner message whose words the model has read, new words join the turn
// once a tool call has begun, and the pump holds the conversation until it ends.
// Callers: `coordinator/intake.ts` and tests.
//
// The pump is the only caller of `talk` on that path. It reads the turn itself, so a reader that
// goes away (LiveKit closes its stream on barge-in) does not close the turn; each delta goes to the
// current message's reader while one is attached, else nowhere. It writes every `agent_said` row of
// the path (`mind: "brain"`): a detached reader's row is issued in the same synchronous step, so
// LiveKit's later played-text patch finds it; a superseded message's row is empty; the current
// message's row is written at the turn's end. A failed turn is retried for the newest message held,
// and a message's second failure reaches its reader. Intake gives the end steps (the tail, `idle`,
// the owner-idle trigger and waiting wakes), which run when the pump ends, never when a reader closes.
// A round's end reaches the current reader behind the round's text, as a mark its consumer meets in order (d-voiceflush-1).

import type { TurnInput } from "../controller/turn";
import { isTerminalOverflow } from "../controller/context-overflow";
import type { OwnerOptions } from "./intake";
import type { Conv, Journal } from "./journal";

/** A failed turn runs once more for the same message, then the failure reaches its reader (design 6.2, as `intake.ts`). */
const ATTEMPTS = 2;

type Reader = {
  /** Gives text to the `owner()` call; false once the call ended or its consumer stopped reading. */
  push(text: string): boolean;
  /** Queues `callback` behind the text already pushed; `read` calls it when its consumer asks for the next item. Nothing once ended or closed. */
  mark(callback: () => void): void;
  /** Ends the `owner()` call, with an error to throw when given. */
  end(failure?: { error: unknown }): void;
  read(): AsyncIterable<string>;
};

/** One owner message the pump holds: its row's seq, its words, its options, and the reader of its `owner()` call. */
export type Held = {
  written: Promise<number>;
  /** Set once the pump awaited `written`; every message the turn's text can belong to has it. */
  seq?: number;
  text: string;
  options: OwnerOptions;
  reader: Reader;
  /** The text forwarded to its reader. */
  said: string;
  /** Text still goes to its reader. */
  attached: boolean;
  /** Its `agent_said` row is issued, or it gets none (a stop while the host stops, a second failure). */
  rowed: boolean;
};

type Pump = {
  current: Held;
  pending: Held[];
  toolBegun: boolean;
  ended: boolean;
  /** The running turn's controller: an aborted turn is joined by nobody. */
  controller?: AbortController;
  /** Rows issued and not yet awaited: each is written before the next turn starts (R4). */
  rows: Promise<unknown>[];
  /** What the last `joined()` call took, for `onJoin`. */
  joining: Held[];
};

export type VoiceJoinDeps = {
  journal: Pick<Journal, "add">;
  talk(input: TurnInput): AsyncIterable<string>;
  /** Intake's turn in flight per conversation, which `abort` stops. */
  running: Map<Conv, AbortController>;
  /** Intake's `close()` flag: a turn stopped from now on writes no row. */
  stopping(): boolean;
  onStage?(stage: string, fields?: Record<string, unknown>): void;
};

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function reader(): Reader {
  const queue: (string | (() => void))[] = [];
  let done = false;
  let closed = false;
  let failure: { error: unknown } | undefined;
  let wake: (() => void) | undefined;
  return {
    push(text) {
      if (done || closed) return false;
      queue.push(text);
      wake?.();
      return true;
    },
    mark(callback) {
      if (done || closed) return;
      queue.push(callback);
      wake?.();
    },
    end(given) {
      if (done) return;
      done = true;
      failure = given;
      wake?.();
    },
    async *read() {
      try {
        for (;;) {
          const next = queue.shift();
          if (typeof next === "function") {
            next();
            continue;
          }
          if (next !== undefined) {
            yield next;
            continue;
          }
          if (done) {
            if (failure !== undefined) throw failure.error;
            return;
          }
          await new Promise<void>((resolve) => { wake = resolve; });
        }
      } finally {
        closed = true;
      }
    },
  };
}

export function createVoiceJoin(deps: VoiceJoinDeps) {
  const pumps = new Map<Conv, Pump>();

  // Voice rooms never play a leading [SILENT] reply (home-llm.ts, delivery.ts); only a cut report otherwise rewrites heard (d-silentheard-1).
  const agentSaid = (conv: Conv, seq: number, said: string, interrupted: boolean) =>
    deps.journal.add({ kind: "agent_said", conv, payload: { reply_to: seq, full: said, heard: !interrupted && said.trimStart().startsWith("[SILENT]") ? "" : said, interrupted, mind: "brain" } });

  /** Keeps an issued row for `settle`; a failed write is logged, never thrown into the turn (E7). */
  const track = (conv: Conv, pump: Pump, row: Promise<unknown>): void => {
    pump.rows.push(row.catch((error: unknown) => deps.onStage?.("voice_join_row_failed", { conv, message: messageOf(error) })));
  };

  const settle = async (pump: Pump): Promise<void> => {
    while (pump.rows.length > 0) await Promise.all(pump.rows.splice(0));
  };

  /** R2: the current message's reader goes away; its row is issued now, with no `await` before it. */
  function detach(conv: Conv, pump: Pump): void {
    const held = pump.current;
    if (held.rowed) return;
    held.rowed = true;
    held.attached = false;
    if (!deps.stopping()) {
      track(conv, pump, agentSaid(conv, held.seq!, held.said, true));
      held.options.onCut?.();
    }
    held.reader.end();
  }

  /** R2: an older held message is not answered; its empty row follows its own `owner_said`, then its call ends with no text. */
  function supersede(conv: Conv, pump: Pump, held: Held): void {
    if (held.rowed) return;
    held.rowed = true;
    held.attached = false;
    if (deps.stopping()) {
      held.reader.end();
      return;
    }
    track(conv, pump, held.written.then(
      async (seq) => {
        await agentSaid(conv, seq, "", true);
        held.options.onCut?.();
        held.reader.end();
      },
      (error: unknown) => held.reader.end({ error }),
    ));
  }

  /** Takes every pending message (the call empties `pending` at once); a message whose `owner_said` failed is left out and its call gets the error. */
  async function take(pump: Pump): Promise<Held[]> {
    const taken: Held[] = [];
    for (const held of pump.pending.splice(0)) {
      try {
        held.seq = await held.written;
        taken.push(held);
      } catch (error) {
        held.rowed = true;
        held.reader.end({ error });
      }
    }
    return taken;
  }

  /** The newest taken message is the next trigger; the older ones are superseded. Undefined when none was written. */
  async function promote(conv: Conv, pump: Pump): Promise<Held | undefined> {
    const taken = await take(pump);
    const newest = taken.pop();
    for (const held of taken) supersede(conv, pump, held);
    return newest;
  }

  /** The turn stopped (a cut before a tool call, `abort`): unless the host stops, the current message's row, then every pending one superseded. */
  async function stop(conv: Conv, pump: Pump): Promise<void> {
    pump.ended = true;
    const held = pump.current;
    if (!held.rowed) {
      held.rowed = true;
      held.attached = false;
      if (!deps.stopping()) track(conv, pump, agentSaid(conv, held.seq!, held.said, true).then(() => held.options.onCut?.()));
    }
    for (const older of pump.pending.splice(0)) supersede(conv, pump, older);
    await settle(pump);
  }

  /** One turn for `trigger`; the text goes to whichever message is current while it arrives. */
  async function turn(conv: Conv, pump: Pump, trigger: Held, controller: AbortController): Promise<{ error: unknown } | undefined> {
    const { tag } = trigger.options;
    const input: TurnInput = {
      conv, seq: trigger.seq!, text: trigger.text, signal: controller.signal,
      ...(tag === undefined ? {} : { tag }),
      ...(trigger.options.asked === undefined ? {} : { asked: trigger.options.asked }),
      onToolBegin: () => {
        if (!controller.signal.aborted) pump.toolBegun = true;
      },
      // Behind the round's text still in the reader's queue; a detached reader's speech has stopped.
      onSegmentEnd: () => {
        const held = pump.current;
        if (held.attached && held.options.onSegmentEnd !== undefined) held.reader.mark(held.options.onSegmentEnd);
      },
      joined: async () => {
        pump.joining = await take(pump);
        return pump.joining.map((held) => ({ seq: held.seq!, text: held.text, ...(held.options.tag === undefined ? {} : { tag: held.options.tag }) }));
      },
      onJoin: (seqs) => {
        const taken = pump.joining.filter((held) => seqs.includes(held.seq!));
        const newest = taken.pop();
        if (newest === undefined) return;
        for (const held of [pump.current, ...taken]) supersede(conv, pump, held);
        // Joined words were answered under the running turn's binding, so a retry keeps it (evo-p1-fix).
        newest.options = { ...newest.options, asked: trigger.options.asked };
        pump.current = newest;
      },
    };
    deps.running.set(conv, controller);
    try {
      for await (const delta of deps.talk(input)) {
        const held = pump.current;
        if (held.attached && held.reader.push(delta)) held.said += delta;
      }
      return undefined;
    } catch (error) {
      return { error };
    } finally {
      if (deps.running.get(conv) === controller) deps.running.delete(conv);
    }
  }

  /** Runs turns until no message waits; `end` (intake's end steps) runs before the last reader ends. */
  async function run(conv: Conv, pump: Pump, before: Promise<void> | undefined, end: () => Promise<void>): Promise<void> {
    let trigger = pump.current;
    let attempt = 1;
    let failure: { error: unknown } | undefined;
    try {
      trigger.seq = await trigger.written;
      await before;
      pumps.set(conv, pump);
      for (;;) {
        await settle(pump);
        const controller = new AbortController();
        pump.controller = controller;
        pump.toolBegun = false;
        const failed = await turn(conv, pump, trigger, controller);
        if (controller.signal.aborted) {
          await stop(conv, pump);
          return;
        }
        const held = pump.current;
        if (failed === undefined) {
          // R3, then the next trigger is the newest message the turn never took.
          if (!held.rowed) {
            held.rowed = true;
            held.attached = false;
            track(conv, pump, agentSaid(conv, held.seq!, held.said, false));
          }
          await settle(pump);
          let next: Held | undefined;
          while (next === undefined && pump.pending.length > 0) next = await promote(conv, pump);
          if (next === undefined) {
            pump.ended = true;
            return;
          }
          held.reader.end();
          pump.current = next;
          trigger = next;
          attempt = 1;
          continue;
        }
        // A failed model call (blocker 2): the next attempt answers the newest message held.
        // Behind the failed attempt's text still in the reader's queue, as a round's end (k-mouthroute-1).
        if (held.attached && held.options.onAttemptFailed !== undefined) held.reader.mark(held.options.onAttemptFailed);
        await deps.journal.add({ kind: "turn_failed", conv, payload: { reply_to: held.seq!, message: messageOf(failed.error) } });
        let next: Held | undefined;
        while (next === undefined && pump.pending.length > 0) next = await promote(conv, pump);
        if (next !== undefined) {
          supersede(conv, pump, held);
          pump.current = next;
          trigger = next;
          attempt = 1;
          continue;
        }
        // A request past the model's window after trimming is not run again for the same words: its tools have run (k-context-overflow-1).
        const again = !isTerminalOverflow(failed.error);
        if (again && trigger !== held) {
          trigger = held;
          attempt = 1;
          continue;
        }
        if (again && attempt < ATTEMPTS) {
          attempt += 1;
          continue;
        }
        // The second failure of one message: its two `turn_failed` rows and no `agent_said` (R1).
        pump.ended = true;
        held.rowed = true;
        failure = failed;
        return;
      }
    } catch (error) {
      // An `owner_said` or `turn_failed` write failed: the reader gets the error, as `owner()` gave it before.
      pump.ended = true;
      failure = { error };
    } finally {
      pump.ended = true;
      if (pumps.get(conv) === pump) pumps.delete(conv);
      await end().catch((error: unknown) => deps.onStage?.("voice_join_end_failed", { conv, message: messageOf(error) }));
      pump.current.reader.end(failure);
      for (const held of pump.pending.splice(0)) held.reader.end(failure);
    }
  }

  return {
    /** The message an `owner()` call holds; `read` gives its text. */
    hold(written: Promise<number>, text: string, options: OwnerOptions): Held {
      return { written, text, options, reader: reader(), said: "", attached: true, rowed: false };
    },
    /** Synchronous: the message joins the running turn when a tool call has begun; else false, and the caller cuts and starts. */
    join(conv: Conv, held: Held): boolean {
      const pump = pumps.get(conv);
      if (pump === undefined || pump.ended || !pump.toolBegun || pump.controller?.signal.aborted === true) return false;
      for (const older of pump.pending) supersede(conv, pump, older);
      pump.pending.push(held);
      detach(conv, pump);
      return true;
    },
    /** A new pump with `held` as its trigger, after `before` (the previous turn's tail); `end` runs once when it ends. */
    start(conv: Conv, held: Held, before: Promise<void> | undefined, end: () => Promise<void>): void {
      const pump: Pump = { current: held, pending: [], toolBegun: false, ended: false, rows: [], joining: [] };
      void run(conv, pump, before, end).catch((error: unknown) => deps.onStage?.("voice_join_failed", { conv, message: messageOf(error) }));
    },
    /** The owner spoke over a turn whose tool call has begun: its speech stops, the turn does not (true). False: the caller aborts. */
    cut(conv: Conv): boolean {
      const pump = pumps.get(conv);
      if (pump === undefined || pump.ended || !pump.toolBegun) return false;
      detach(conv, pump);
      return true;
    },
    /** The text of `held`'s turn, after its `owner_said` seq reached `onSeq`. */
    async *read(held: Held): AsyncIterable<string> {
      held.options.onSeq?.(await held.written);
      yield* held.reader.read();
    },
  };
}
