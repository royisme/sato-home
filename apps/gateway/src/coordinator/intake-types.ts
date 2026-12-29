// The public contract of intake (`intake.ts`, which re-exports it): its dependencies, the wake seam it
// shares with delivery, and the options of one owner message. Types only.

import type { QuestionSnapshots } from "../agent/task-commands";
import type { TurnInput } from "../controller/turn";
import type { VoiceTone } from "../types";
import type { Conv, Journal, ThreadConv } from "./journal";

/**
 * The judge's word on one owner message on voice (k-gate-1): `silent`, it was not said to the agent, so the agent says
 * nothing and the brain sleeps; `woken`, a held command or an open task question gives it to the brain; neither, the mouth
 * decides. `tone` is the voice's, for both minds (k-geminidecision-1).
 */
export type JudgeDecision = { silent: boolean; woken: boolean; tone?: VoiceTone };

/** One question to the judge, given back at once. `hears`: the judge gets the audio and may give a tone, so the mouth's request waits for the answer. */
export type JudgeAsked = { hears: boolean; decision: Promise<JudgeDecision> };

export type IntakeDeps = {
  oneMind?(): boolean;
  journal: Pick<Journal, "add">;
  /** The controller turn (`controller/turn.ts`). */
  talk(input: TurnInput): AsyncIterable<string>;
  /** The think row of an owner message on voice (k-mind-1, k-geminidecision-1): `run.ts` enqueues it for the brain. */
  think?(conv: Conv, seq: number, text: string, tone?: VoiceTone): Promise<void>;
  /** Whether an owner message on voice was said to the agent (k-gate-1, `coordinator/brain-judge.ts`); absent: the mouth alone decides. Called once, as the mouth's first attempt starts, under that attempt's signal; no word is yielded before its answer. */
  judge?(conv: Conv, seq: number, text: string, signal: AbortSignal, audio?: Int16Array): JudgeAsked;
  onStage?(stage: string, fields?: Record<string, unknown>): void;
  setTimer?(callback: () => void, ms: number): unknown;
  clearTimer?(handle: unknown): void;
  /** The clock of a brain turn's start (k-mind-1). */
  now?(): number;
  /** Whether a bot is a member of the thread now (`membersOf`, k-bot-1); absent: no bot is. */
  isMember?(conv: ThreadConv, name: string): boolean;
  /** The pending questions now, read as words arrive (evo-p1-fix, `asked-questions.ts`); absent: each turn reads for itself. */
  openQuestions?(): Promise<QuestionSnapshots>;
  /** Called synchronously as an owner message reaches `owner`, before anything waits, so background maintenance of `conv` stops at once (d-compact-isolation-1). */
  onOwnerInput?(conv: Conv): void;
};

/** What delivery gives intake once it exists (`wakeThrough`): the one place wake rows are sent, and the owner-idle trigger. */
export type WakeDelivery = {
  /** Delivery owns the rows and transport; only intake calls the controller (k-deliver-1). `twoMinds`: a voice wake keeps the mode it was admitted in to its end, whatever the live switch says meanwhile (k-cutwork-1). */
  runWake(conv: Conv, rowIds: string[], talk: WakeTalk, hold: WakeHold, twoMinds?: true): Promise<void>;
  /** An owner turn ending is a real trigger for pending delivery, including a previous failure. */
  onOwnerIdle(conv: Conv): Promise<void>;
};

/** A wake uses the same controller with no owner retry. */
export type WakeTalk = (seq: number, text: string, onSegmentEnd: () => void) => AsyncIterable<string>;

/**
 * The conversation taken for one segment of a wake turn (k-mind-1). `controller` is the brain turn's on
 * voice, and `speech` this segment's own with two minds: the owner's words stop the speech, never the work
 * (k-cutwork-1). With one mind there is no `speech` and a cut segment stops the turn. `telegram` and
 * `self` hold the conversation for the whole turn already, so their slot is free at once and carries none. `release(true)` says it was the wake's last segment.
 * With two minds a segment gets no slot when its answer is outdated (k-oldanswer-1): `asked` is the highest number of
 * the owner's messages the turn answers, and a newer one waits for the brain's next turn.
 */
export type WakeSlot = { release(last?: boolean): void; controller?: AbortController; speech?: AbortController };
export type WakeHold = (asked?: number) => Promise<WakeSlot | undefined>;

export type OwnerOptions = {
  /** Where one of the reply's messages ends and a tool round begins (d-seg-1). */
  onSegmentEnd?: () => void;
  /** An attempt failed: the text the channel holds since its last segment end is not the agent's words; drop it (k-agentloop-1). */
  onAttemptFailed?(): void;
  /** The channel's tag line before the owner's words (`telegramChannel(kind).tag`); kept in the row for recovery. */
  tag?: string;
  /** The channel speaks this reply (a Telegram voice note answered in `voice` mode); `device` and `page` are spoken by their conversation. */
  spoken?: true;
  /** Recovery: the `owner_said` row already written; nothing new is written. */
  seq?: number;
  /** The trigger's `owner_said` seq, once, before the turn starts (a voice channel keys the heard text by it). */
  onSeq?(seq: number): void;
  /** Called once when this turn is stopped (by `abort` or by the owner's next words), right after its `interrupted` `agent_said` row is written. */
  onCut?(): void;
  /** Task id of the single bot-sent message the owner replied to (k-heldcmd-1). */
  replyTask?: string;
  /** The page's own id of this send (k-webuiledger-1): kept in the `owner_said` row and given back with its line; no prompt reads it. */
  clientMsgId?: string;
  /** The identities the owner picked, in order (`butler` or a bot, k-bot-1); kept in the row and used in a thread only, because the butler alone has the other conversations. */
  to?: string[];
  /** Recovery: a picked identity already replied before the restart, so the butler does not step in (evo-0a). */
  turnRan?: true;
  /** Called before each turn of the message with its identity's name (`butler` for the butler). */
  onSpeaker?(name: string): void;
  /** 16 kHz mono PCM16 of this voice utterance, forwarded to the judge only (k-geminidecision-1). */
  audio?: Int16Array;
  /** Set by intake, never by a channel: the questions this message's turns may answer (evo-p1-fix). */
  asked?: Promise<QuestionSnapshots>;
};
