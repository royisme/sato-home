// Intake (k-coord-1, design 5.2): the only caller of the controller turn. An owner's message is
// written to the journal at once, then the busy rules (K6) say whether its turn starts now or waits
// behind the conversation's reply. Each conversation has its own state and queue in memory, so a
// Telegram turn never waits for the page's old conversation. Queued messages run one turn each, in
// the order they reached intake (no merging: each message gets its own answer). A failed turn is
// recorded and run once more; a second failure reaches the caller. `abort` stops the turn in flight
// and records what the caller got of it.
//
// On voice (k-voicebusy-1, design K5, K6) a channel reports when the owner and the agent speak: a
// wake waits until both are silent and `QUIET_TAIL_MS` has passed, and the owner's words cut the
// reply in flight and start their own turn. Text and `self` read only whether a turn runs. `close`
// marks the host as stopping (k-devrecover-1): a turn it stops is not the owner's cut, so its
// sentence stays unanswered for the next start's recovery.
//
// The mouth and the brain (k-mind-1, voice only: "同意，嘴巴只给语音，Telegram 不要"). On `device` and
// `page` an owner turn is the mouth's, and its end writes a think row that gives the words to the
// brain. A wake turn there is the brain's: it starts at once and holds nothing while it thinks; each
// segment it speaks takes the conversation through `hold` (the slot) only when a wake could start, so
// an owner message always goes first and two speeches never overlap. `telegram`, `chat` and `self` keep one
// brain turn per input, and a wake turn there holds the conversation to its end. A thread
// (k-thread-1) is a text conversation like `telegram`, from whichever caller gives its words.
// With `controller.mouth.enabled` off, voice has no mouth or judge, an owner turn there is the brain's,
// and a wake there holds the conversation as on `telegram` (k-onemind-1). There one pump per
// conversation (`voice-join.ts`, k-voicejoin-1) runs the owner turns: words after a tool call has
// begun join the running turn, and `cut` (the channel's barge-in) then stops only the speech.
//
// The judge (k-jev-1) stands in front of the brain on voice: before the mouth's first attempt it says
// whether the brain also gets the message. A "no" gives the mouth `woken: false` and its hand-off
// callback (k-handoff-1); either can wake the brain for the one think row at the reply's end.
// A cut during the judge's wait ends the attempt with no text and wakes nobody.
//
// The members a page message names (k-bot-1, in a thread only) answer one turn each, in the order
// picked, inside the message's one tail; a cut or a failed turn ends the sequence, and with no name,
// or none still a member, the butler answers.
//
// Callers: `channels/telegram/telegram-chat.ts` (through `run.ts`), recovery and delivery; a voice
// channel calls `report`. Wake rows coalesce behind owner messages; their one attempt includes
// transport before releasing the conversation. Delivery is built after intake and calls it, so it
// is given through `wakeThrough` once it exists, not at construction. A test passes a scripted
// `talk`, calls `wakeThrough` with a scripted wake delivery, and passes `think`, the clock and timers.

import { isThread, type Conv, type OwnConv } from "./journal";
import { decide, type ConvState, type Medium } from "./busy";
import type { VoiceTone } from "../types";
import { recordOwnerWords } from "../executor/owner-words";
import { createVoiceJoin } from "./voice-join";
import { isTerminalOverflow } from "../controller/context-overflow";
import { answerers } from "./picked-members";
import { createAskedQuestions, thinkRowId } from "./asked-questions";
import type { IntakeDeps, JudgeDecision, OwnerOptions, WakeDelivery, WakeHold, WakeSlot, WakeTalk } from "./intake-types";

export type { IntakeDeps, JudgeDecision, OwnerOptions, WakeDelivery, WakeHold, WakeSlot, WakeTalk };

/** How each conversation reaches the owner (design K3); `self` is heard by nobody. */
const MEDIUM: Record<OwnConv, Medium> = { page: "voice", device: "voice", telegram: "text", self: "none", chat: "text" };

/** A thread's medium is text, whichever channel carries it (k-thread-1). */
const mediumOf = (conv: Conv): Medium => (isThread(conv) ? "text" : MEDIUM[conv]);

/** A turn runs once more after a failure, then the failure reaches the caller (design 6.2). */
const ATTEMPTS = 2;

/** A voice conversation is idle after the agent and the owner are both silent and this much quiet has passed (design K5). */
export const QUIET_TAIL_MS = 1500;

export type Intake = ReturnType<typeof createIntake>;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function createIntake(deps: IntakeDeps) {
  const setTimer = deps.setTimer ?? ((callback: () => void, ms: number) => setTimeout(callback, ms));
  const clearTimer = deps.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const states = new Map<Conv, ConvState>();
  /** Voice only: who speaks now, as the channel last reported it. */
  const speaking = new Map<Conv, { owner: boolean; agent: boolean }>();
  /** Voice only: the quiet tail running after both fell silent. */
  const quiet = new Map<Conv, unknown>();
  /** The end of the last turn each conversation accepted: the next message waits for it. */
  const tails = new Map<Conv, Promise<void>>();
  /** The turn in flight per conversation, which `abort` stops. */
  const running = new Map<Conv, AbortController>();
  /** Only waiting wakes merge; an owner message always joins the turn queue ahead of them. */
  const waiting = new Map<Conv, Set<string>>();
  /** Set by `close()`, never cleared: the host is stopping, so a turn stopped from now on is not an owner's cut. */
  let stopping = false;
  const now = deps.now ?? Date.now;
  /** Given once by `wakeThrough`; before it, a wake throws and an owner turn's end calls nothing. */
  let delivery: WakeDelivery | undefined;
  /** Voice only: the running brain turn, since when, and its controller (k-mind-1). */
  const thinking = new Map<Conv, { since: number; controller: AbortController }>();
  /** Voice only: the brain segment that waits for the slot; one brain turn runs per conversation. */
  const slotWaiter = new Map<Conv, () => void>();
  /** Voice only: a mouth reply whose speech the channel has not yet reported over (k-mind-1 item g). */
  const mouthPending = new Set<Conv>();
  const questions = createAskedQuestions(deps.openQuestions, deps.onStage);
  /** Voice with one mind: the owner turns' pumps (k-voicejoin-1). */
  const voiceJoin = createVoiceJoin({
    journal: deps.journal, talk: deps.talk, running, stopping: () => stopping,
    ...(deps.onStage === undefined ? {} : { onStage: deps.onStage }),
  });

  /**
   * The state a decision reads. On voice a reply plays on after its turn's text ended, so the agent's
   * speech counts as replying; the owner's speech and the quiet tail hold only a wake, because the
   * owner's final words can arrive while the channel still reports them speaking (k-voicebusy-1). A
   * mouth reply not yet reported spoken holds a wake as replying (k-mind-1 item g).
   */
  function stateOf(conv: Conv, input: "owner" | "wake"): ConvState {
    if (mediumOf(conv) !== "voice") return states.get(conv) ?? "idle";
    const speech = speaking.get(conv);
    if (tails.has(conv) || speech?.agent === true || (input === "wake" && mouthPending.has(conv))) return "replying";
    return input === "wake" && (speech?.owner === true || quiet.has(conv)) ? "owner_speaking" : "idle";
  }

  /** A wake turn's stream: an aborted turn's row is written here, unless the host is stopping (k-mind-1 item h). */
  const wakeTalk = (conv: Conv, rowIds: string[], controller: AbortController): WakeTalk => async function* (seq, text, onSegmentEnd) {
    let said = "";
    const asked = questions.wake(rowIds);
    try {
      for await (const delta of deps.talk({ conv, seq, text, onSegmentEnd, signal: controller.signal, ...(asked === undefined ? {} : { asked }) })) {
        said += delta;
        yield delta;
      }
    } finally {
      if (controller.signal.aborted && !stopping) {
        await deps.journal.add({ kind: "agent_said", conv, payload: { reply_to: seq, full: said, heard: said, interrupted: true, mind: "brain" } });
      }
    }
  };

  /** Voice: the waiting brain segment takes the conversation when a wake could start now (k-mind-1 item c). */
  function trySlot(conv: Conv): void {
    const take = slotWaiter.get(conv);
    if (take === undefined || decide("wake", mediumOf(conv), stateOf(conv, "wake")) !== "start") return;
    slotWaiter.delete(conv);
    take();
  }

  /** Voice: a brain turn starts at once and is not awaited; its end tries the waiting rows again (k-mind-1 item b). */
  function drainBrain(conv: Conv): Promise<void> {
    trySlot(conv);
    const rows = waiting.get(conv);
    if (rows === undefined || thinking.has(conv)) return Promise.resolve();
    waiting.delete(conv);
    const controller = new AbortController();
    thinking.set(conv, { since: now(), controller });
    const hold: WakeHold = () => new Promise<WakeSlot>((resolve) => {
      slotWaiter.set(conv, () => {
        // The slot takes the conversation as a turn does; its release gives it back as a turn's end does.
        states.set(conv, "replying");
        let give = () => {};
        const tail = new Promise<void>((done) => { give = done; });
        tails.set(conv, tail);
        running.set(conv, controller);
        resolve({
          controller,
          release: () => {
            if (running.get(conv) === controller) running.delete(conv);
            give();
            if (tails.get(conv) === tail) {
              tails.delete(conv);
              states.set(conv, "idle");
            }
          },
        });
      });
      trySlot(conv);
    });
    void (async () => {
      try {
        await delivery?.runWake(conv, [...rows], wakeTalk(conv, [...rows], controller), hold);
      } catch (error) {
        await deps.journal.add({ kind: "turn_failed", conv, payload: { rows: [...rows], message: messageOf(error) } });
        deps.onStage?.("turn_failed", { conv, rows: rows.size });
      } finally {
        const pending = waiting.get(conv);
        questions.forget([...rows].filter((id) => !pending?.has(id)));
        if (thinking.get(conv)?.controller === controller) thinking.delete(conv);
      }
      // A new row during this turn is a new trigger. A failure alone schedules nothing.
      await drainBrain(conv);
    })().catch(() => deps.onStage?.("wake_failed", { conv }));
    return Promise.resolve();
  }

  function drainWake(conv: Conv): Promise<void> {
    if (mediumOf(conv) === "voice" && deps.oneMind?.() !== true) return drainBrain(conv);
    const rows = waiting.get(conv);
    if (rows === undefined || tails.has(conv) || decide("wake", mediumOf(conv), stateOf(conv, "wake")) !== "start") return Promise.resolve();
    waiting.delete(conv);
    states.set(conv, "replying");
    let release = () => {};
    const tail = new Promise<void>((resolve) => { release = resolve; });
    tails.set(conv, tail);
    const controller = new AbortController();
    running.set(conv, controller);
    return (async () => {
      try {
        // These wakes hold the whole turn; a voice slot carries its controller so a cut stops it (k-onemind-1).
        await delivery?.runWake(conv, [...rows], wakeTalk(conv, [...rows], controller), async () => ({ release: () => {}, ...(mediumOf(conv) === "voice" ? { controller } : {}) }));
      } catch (error) {
        await deps.journal.add({ kind: "turn_failed", conv, payload: { rows: [...rows], message: messageOf(error) } });
        deps.onStage?.("turn_failed", { conv, rows: rows.size });
      } finally {
        const pending = waiting.get(conv);
        questions.forget([...rows].filter((id) => !pending?.has(id)));
        if (running.get(conv) === controller) running.delete(conv);
        release();
        if (tails.get(conv) === tail) {
          tails.delete(conv);
          states.set(conv, "idle");
        }
      }
      // A new row during this attempt is a new trigger. A failure alone schedules nothing.
      await drainWake(conv);
    })();
  }

  /** The judge or mouth wakes the brain; accepted hand-off state survives every attempt of this message (k-handoff-1). */
  async function* attempts(conv: Conv, seq: number, text: string, options: OwnerOptions, brain: { woken: boolean; note?: string; handed?: boolean; tone?: VoiceTone }, mind: "mouth" | "brain", identity?: string): AsyncIterable<string> {
    const { onSegmentEnd, tag, spoken } = options;
    // A cut turn's row: what the owner got of it, and the bot that spoke it (k-bot-1).
    const cutRow = async (said: string) => {
      await deps.journal.add({ kind: "agent_said", conv, payload: { reply_to: seq, full: said, heard: mind === "mouth" ? "" : said, interrupted: true, mind, ...(brain.handed ? { handed: true, note: brain.note } : {}), ...(identity === undefined ? {} : { speaker: identity }) } });
      options.onCut?.();
    };
    for (let attempt = 1; ; attempt += 1) {
      const controller = new AbortController();
      running.set(conv, controller);
      let said = "";
      try {
        // The judge decides whether the brain is woken, once, on the first attempt (k-jev-1, k-geminidecision-1); a cut during its wait ends the attempt with no text and wakes nobody.
        if (mind === "mouth" && attempt === 1 && deps.judge !== undefined) {
          const decision = await deps.judge(conv, seq, text, controller.signal, options.audio);
          brain.woken = decision.woken && !controller.signal.aborted;
          if (!controller.signal.aborted && decision.tone !== undefined) brain.tone = decision.tone;
        }
        const since = thinking.get(conv)?.since;
        const handOff = brain.woken ? undefined : (note?: string) => {
          brain.woken = true;
          brain.note = note;
          brain.handed = true;
        };
        const input = {
          conv, seq, text, signal: controller.signal,
          ...(tag === undefined ? {} : { tag }),
          ...(brain.tone === undefined ? {} : { tone: brain.tone }),
          ...(spoken === undefined ? {} : { spoken }),
          ...(onSegmentEnd === undefined ? {} : { onSegmentEnd }),
          ...(identity === undefined ? {} : { identity }),
          ...(options.asked === undefined ? {} : { asked: options.asked }),
          ...(mind === "mouth" ? { mouth: {
            woken: brain.woken,
            ...(since === undefined ? {} : { thinkingSince: since }),
            ...(brain.handed ? { handed: { note: brain.note } } : handOff === undefined ? {} : { handOff }),
          } } : {}),
        };
        if (!controller.signal.aborted) {
          for await (const delta of deps.talk(input)) {
            said += delta;
            yield delta;
          }
        }
        // A cut mouth reply records nothing heard: only the voice room knows what played, and its report sets it (d-issues-2, #135).
        if (controller.signal.aborted && !stopping) await cutRow(said);
        return;
      } catch (error) {
        if (controller.signal.aborted) {
          if (!stopping) await cutRow(said);
          return;
        }
        options.onAttemptFailed?.();
        await deps.journal.add({ kind: "turn_failed", conv, payload: { reply_to: seq, message: messageOf(error) } });
        // A request past the model's window after trimming is not run again: the turn's tools have run (k-context-overflow-1).
        if (attempt === ATTEMPTS || isTerminalOverflow(error)) throw error;
      } finally {
        if (running.get(conv) === controller) running.delete(conv);
      }
    }
  }

  /** One owner message: its turn's text, as it arrives. */
  async function* owner(conv: Conv, text: string, options: OwnerOptions = {}): AsyncIterable<string> {
    // The owner is back: a silent maintenance turn of this conversation stops now, not at the next host tick (d-compact-isolation-1).
    deps.onOwnerInput?.(conv);
    // The executor's brief and the approval reviewer read the owner's last words (s-ctx-1), as an
    // old-path owner turn records them (`owner-turn.ts`).
    recordOwnerWords(conv, text);
    const voice = mediumOf(conv) === "voice";
    const mouthMode = voice && deps.oneMind?.() !== true;
    // The owner's next message clears the mouth's pending speech (k-mind-1 item g).
    mouthPending.delete(conv);
    // Bound before anything waits: the queue, every retry and every member answer only these (evo-p1-fix).
    const asked = questions.owner(options.seq !== undefined);
    if (asked !== undefined) options = { ...options, asked };
    // Issued before anything waits, so the rows and the queue keep the order the messages arrived in.
    const written = options.seq === undefined
      ? deps.journal.add({
          kind: "owner_said",
          conv,
          payload: {
            text,
            ...(options.tag === undefined ? {} : { tag: options.tag }),
            ...(options.replyTask === undefined ? {} : { replyTask: options.replyTask }),
            ...(options.clientMsgId === undefined ? {} : { clientMsgId: options.clientMsgId }),
            ...(!isThread(conv) || options.to === undefined || options.to.length === 0 ? {} : { to: options.to }),
          },
        })
      : Promise.resolve(options.seq);
    // One mind on voice (k-voicejoin-1): in this synchronous step the words join a turn whose tool call has begun; otherwise they cut it and start a pump.
    if (voice && !mouthMode) {
      const held = voiceJoin.hold(written, text, options);
      if (!voiceJoin.join(conv, held)) {
        const action = decide("owner", "voice", stateOf(conv, "owner"));
        if (action === "cut_and_start") running.get(conv)?.abort();
        const before = tails.get(conv) ?? Promise.resolve();
        let release = () => {};
        const done = new Promise<void>((resolve) => { release = resolve; });
        const tail = before.then(() => done);
        tails.set(conv, tail);
        states.set(conv, "replying");
        // The pump holds the conversation: its end, never a reader's, gives it back.
        voiceJoin.start(conv, held, action === "start" ? undefined : before, async () => {
          release();
          if (tails.get(conv) !== tail) return;
          tails.delete(conv);
          states.set(conv, "idle");
          await delivery?.onOwnerIdle(conv);
          await drainWake(conv);
        });
      }
      yield* voiceJoin.read(held);
      return;
    }
    const action = decide("owner", mediumOf(conv), stateOf(conv, "owner"));
    if (action !== "start" && action !== "queue" && action !== "cut_and_start") throw new Error(`intake: no owner turn for ${action}`);
    // The owner spoke over the reply: it stops as `abort` stops it, and this turn follows its end.
    if (action === "cut_and_start") running.get(conv)?.abort();
    const before = tails.get(conv) ?? Promise.resolve();
    let release = () => {};
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = before.then(() => done);
    tails.set(conv, tail);
    states.set(conv, "replying");
    let seq: number | undefined;
    let said = "";
    let cut = false;
    const brain: { woken: boolean; note?: string; handed?: boolean; tone?: VoiceTone } = { woken: true };
    try {
      seq = await written;
      options.onSeq?.(seq);
      if (action !== "start") await before;
      // One turn per picked identity, in order, in a thread only (k-bot-1, `picked-members.ts`); a cut, a
      // stopping host or a failure (a throw) ends the sequence.
      const picked = isThread(conv) ? options.to ?? [] : [];
      for await (const name of answerers(deps, conv, seq, picked, options.turnRan === true, () => cut || stopping)) {
        options.onSpeaker?.(name);
        for await (const delta of attempts(conv, seq, text, { ...options, onCut: () => { cut = true; options.onCut?.(); } }, brain, mouthMode ? "mouth" : "brain", name === "butler" ? undefined : name)) {
          said += delta;
          yield delta;
        }
      }
    } finally {
      // Flush the owner's last segment before a wake can enqueue its reply (k-deliver-1).
      options.onSegmentEnd?.();
      release();
      // Every owner message on voice woken by the judge or mouth gives its words to the brain, also one a newer message followed (k-mind-1, k-handoff-1).
      if (mouthMode && seq !== undefined && !stopping && brain.woken) {
        const thinkSeq = seq;
        questions.think(thinkSeq, options.asked);
        await deps.think?.(conv, thinkSeq, text, brain.tone).catch((error: unknown) => {
          questions.forget([thinkRowId(thinkSeq)]);
          deps.onStage?.("think_failed", { conv, seq: thinkSeq, message: messageOf(error) });
        });
      }
      if (tails.get(conv) === tail) {
        tails.delete(conv);
        states.set(conv, "idle");
        // A mouth reply holds the brain's speech until the channel reports it over (item g); a cut reply was not spoken on.
        if (mouthMode && !cut && said.trim() !== "" && !said.trimStart().startsWith("[SILENT]")) mouthPending.add(conv);
        await delivery?.onOwnerIdle(conv);
        await drainWake(conv);
      }
    }
  }

  return {
    owner,
    /** Read-only (k-compactplanb-1): a turn runs or waits, a wake waits or thinks, or voice speech, its quiet tail or a mouth reply is pending. */
    isBusy(conv: Conv): boolean {
      const speech = speaking.get(conv);
      return tails.has(conv) || running.has(conv) || waiting.has(conv) || thinking.has(conv) || quiet.has(conv)
        || mouthPending.has(conv) || speech?.owner === true || speech?.agent === true;
    },
    /** Delivery is built after intake and calls it, so `wiring/delivery.ts` gives it here once, right after `createDelivery`. */
    wakeThrough(wakeDelivery: WakeDelivery): void {
      delivery = wakeDelivery;
    },
    /** Voice starts a brain turn now unless one runs (k-mind-1); elsewhere (on voice with one mind, after the pump ends) idle starts now and a busy conversation keeps one set until every queued owner turn ends. */
    async wake(conv: Conv, rowIds: string[]): Promise<void> {
      if (delivery === undefined) throw new Error("intake: wake delivery is not wired");
      const rows = waiting.get(conv) ?? new Set<string>();
      for (const id of rowIds) rows.add(id);
      questions.arrived(rowIds);
      waiting.set(conv, rows);
      await drainWake(conv);
    },
    /** Stops the conversation's turn in flight; its `agent_said` says `interrupted`. */
    async abort(conv: Conv): Promise<void> {
      running.get(conv)?.abort();
    },
    /** The owner spoke over the reply (a voice channel's barge-in): on voice with one mind, once a tool call has begun, only the speech stops and the message's row is written now (k-voicejoin-1); otherwise as `abort`. */
    cut(conv: Conv): void {
      if (!voiceJoin.cut(conv)) running.get(conv)?.abort();
    },
    /** The host is stopping (`run.ts`, the shutdown); an owner turn stopped from now on was not cut by the owner, so it writes no `interrupted` row and calls no `onCut`, and its sentence stays unanswered for recovery at the next start (section 2a, the Coordinator row). It sets a flag that is never cleared. */
    close(): void {
      stopping = true;
    },
    /** A voice channel reports who speaks; when both are silent the quiet tail starts, then waiting wakes are tried. */
    report(conv: Conv, who: "owner" | "agent", value: boolean): void {
      const speech = { owner: false, agent: false, ...speaking.get(conv), [who]: value };
      speaking.set(conv, speech);
      // The mouth's reply has played (k-mind-1 item g): the quiet tail below then tries the brain's slot.
      if (who === "agent" && !value) mouthPending.delete(conv);
      if (quiet.has(conv)) clearTimer(quiet.get(conv));
      quiet.delete(conv);
      if (speech.owner || speech.agent) return;
      quiet.set(conv, setTimer(() => {
        quiet.delete(conv);
        void drainWake(conv).catch(() => deps.onStage?.("wake_failed", { conv }));
      }, QUIET_TAIL_MS));
    },
  };
}
