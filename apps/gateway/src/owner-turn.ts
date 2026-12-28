// The owner's turn, moved out of `voice-loop.ts` (s-tg-4): one module owns the turn itself, so
// the page's spoken turns and Telegram's text turns run the same path — the persona reload before
// the reply. Every turn is answered by the model the owner chose with `/model`: no model reads the
// message before the turn (r-judge-1).
//
// Callers: `run.ts`, which builds this once and hands the same value to the page's voice loop and
// the Telegram channel as peers (d-peers-1), and the tests.

import type { Conversation } from "./agent/conversation";
import type { OwnerChannel } from "./agent/conversation-prompts";
import { recordOwnerWords } from "./executor/owner-words";
import { localStamp } from "./ops/wake";

export type OwnerTurnDeps = {
  conversation: Pick<Conversation, "submit">;
  /** Injected by a test's clock. */
  now?(): Date;
  /** The zone the `[now]` line states (k-now-1), as the wake, routine and task-end turns state it. */
  timeZone: string;
  /** The [tasks] line of the turn (s-ctx-1), computed by the host; undefined for no tasks. */
  tasksLine?(): Promise<string | undefined>;
  /** One line shown with the first owner turn only (a repaired config, s-cfg-1). */
  repairNote?: string;
  /** The deferred tools' line (agent/tool-catalog.ts, k-chan-1), appended to the [tasks] text of every owner turn. */
  deferredLine?(): Promise<string | undefined>;
  /** The start of every owner turn: `run.ts` re-reads the persona here when a file changed (p-a). */
  onOwnerTurn?(): Promise<void>;
  onStage(stage: string, fields?: Record<string, unknown>): void;
};

export type OwnerTurns = {
  /** `whenBusy: "steer"` is the page's spoken turn only (k-bargein-1); Telegram keeps its serial queue. */
  ownerTurn(
    text: string,
    options?: { heard?: string; channel?: OwnerChannel; onSegmentEnd?: () => void; whenBusy?: "steer" },
  ): AsyncIterable<string>;
  /** One Telegram turn (s-tg-4, s-tg-6): the same owner turn, its reply read as text on the phone. */
  ownerText(
    text: string,
    options: { channel: OwnerChannel; onSegmentEnd?: () => void },
  ): AsyncIterable<string>;
};

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function createOwnerTurns(deps: OwnerTurnDeps): OwnerTurns {
  const { conversation, onStage } = deps;
  let pendingNote = deps.repairNote;

  /** Every owner turn refreshes the persona, builds the host's lines and reaches the model. */
  async function* ownerTurn(
    text: string,
    submitOptions?: { heard?: string; channel?: OwnerChannel; onSegmentEnd?: () => void; whenBusy?: "steer" },
  ): AsyncIterable<string> {
    try {
      await deps.onOwnerTurn?.();
    } catch (error) {
      // The old instructions stay: a persona problem must never keep a turn from running.
      onStage("persona_failed", { message: messageOf(error) });
    }
    recordOwnerWords(undefined, text);
    const line = await deps.tasksLine?.();
    // A fact with one right answer, so the host's clock states it (k-now-1): every owner turn opens
    // with the local time, before the repair note, the [tasks] line and the deferred-tools line.
    const tasks = [
      `[now] ${localStamp((deps.now?.() ?? new Date()).getTime(), deps.timeZone)} (${deps.timeZone})`,
      pendingNote,
      line,
      await deps.deferredLine?.(),
    ].filter((part) => part !== undefined).join("\n");
    pendingNote = undefined;
    yield* conversation.submit(text, { ...submitOptions, tasks });
  }

  /**
   * One Telegram turn (a typed text, s-tg-4, or a voice note's transcript, s-tg-6): the deltas of
   * the owner turn, read as text on the phone.
   */
  async function* ownerText(
    text: string,
    options: { channel: OwnerChannel; onSegmentEnd?: () => void },
  ): AsyncIterable<string> {
    yield* ownerTurn(text, options);
  }

  return { ownerTurn, ownerText };
}
