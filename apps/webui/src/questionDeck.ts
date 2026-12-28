// The room's single-choice question cards (evo-a2, dev guide 7.4): a card is kept by `id:revision` for as long as
// the room is open, so an attention read that drops it (answered on Telegram, expired, cancelled) never makes it
// vanish under the owner's hand. A dropped card goes to `checking`, reads `GET /api/questions/:id` and settles in
// one of the terminal states below, read-only until "Got it" or the room changes. A new revision is a new card:
// the old selection is never carried over. Every async result checks that the deck is alive and the card is
// still in the state that started the call, so a late answer writes nothing (web-rules "Async and races").
//
// Callers: `RoomCards.tsx` builds one per mounted room. A test passes a fake `fetch` through `deps.api`.
import {
  type AnswerOutcome,
  answerQuestion,
  type ChoiceQuestion,
  type QuestionApiDeps,
  type QuestionStatus,
  type QuestionVia,
  readQuestionStatus,
} from "./api-questions";
import { reasonOf } from "./chatStore";
import type { TextKey } from "./text";

/** `pending` and `submitting` take input; `checking` waits for the status read; the rest are read-only. */
export type CardState =
  | "pending"
  | "submitting"
  | "checking"
  | "answered"
  | "answered_uncertain"
  | "answered_elsewhere"
  | "expired"
  | "closed"
  | "stale";

/** Why a `closed` card ended: the task stopped before the answer arrived, or the question was withdrawn. */
export type ClosedWhy = "undelivered" | "withdrawn";

export type Notice = { key: TextKey; values: Record<string, string> };

export type QuestionCardView = {
  key: string;
  spec: ChoiceQuestion;
  selectedIndex: number | null;
  state: CardState;
  notice: Notice | null;
  answeredVia?: QuestionVia;
  closedWhy?: ClosedWhy;
};

export type QuestionDeckDeps = {
  api: QuestionApiDeps;
  /** Reads the attention again after an answer or a check: the card's source of truth. */
  refresh(): void;
};

const keyOf = (question: Pick<ChoiceQuestion, "id" | "revision">): string => `${question.id}:${question.revision}`;

const isOpen = (state: CardState): boolean => state === "pending" || state === "submitting";

/**
 * D6 = a: the hint "tell the butler your answer below" is true only while the owner's words can answer
 * this one question, so it shows for exactly one open card and never for two or more.
 */
export const showsTextHint = (cards: readonly QuestionCardView[]): boolean =>
  cards.filter((card) => isOpen(card.state)).length === 1;

const failed = (error: unknown, key: TextKey): Notice => ({ key, values: { reason: reasonOf(error) } });

export function createQuestionDeck(deps: QuestionDeckDeps) {
  const held = new Map<string, QuestionCardView>();
  const listeners = new Set<() => void>();
  let alive = true;

  const changed = (): void => {
    for (const listener of listeners) listener();
  };

  /** Replaces the card with its next view; true when the card is still there and the deck alive. */
  const update = (key: string, from: CardState, next: Partial<QuestionCardView>): boolean => {
    const card = held.get(key);
    if (!alive || card === undefined || card.state !== from) return false;
    held.set(key, { ...card, ...next });
    changed();
    return true;
  };

  /** The card a status read ended in; `pending` returns the card to the owner. */
  const settle = (key: string, from: CardState, status: QuestionStatus | null): void => {
    if (status === null || status.status === "cancelled" || status.status === "closed") {
      update(key, from, { state: "closed", closedWhy: "withdrawn", notice: null });
    } else if (status.status === "expired") {
      update(key, from, { state: "expired", notice: null });
    } else if (status.status === "pending") {
      update(key, from, { state: "pending", notice: null });
    } else if (status.delivery === "abandoned") {
      update(key, from, { state: "closed", closedWhy: "undelivered", notice: null });
    } else if (status.delivery === "uncertain") {
      update(key, from, { state: "answered_uncertain", notice: null });
    } else if (status.answeredVia !== "page") {
      update(key, from, {
        state: "answered_elsewhere",
        notice: null,
        ...(status.answeredVia === undefined ? {} : { answeredVia: status.answeredVia }),
      });
    } else {
      update(key, from, { state: "answered", notice: null });
    }
  };

  /** Reads the status of a card that left the attention or whose submit got no answer. */
  const check = async (key: string, from: CardState): Promise<void> => {
    const card = held.get(key);
    if (card === undefined || !update(key, from, { state: "checking", notice: null })) return;
    try {
      settle(key, "checking", await readQuestionStatus(deps.api, card.spec.id));
    } catch (error) {
      update(key, "checking", { notice: failed(error, "question.checkFailed") });
    }
  };

  const settleAnswer = (key: string, outcome: AnswerOutcome): void => {
    const from = "submitting";
    if (outcome.kind === "answered") {
      const state =
        outcome.delivery === "uncertain"
          ? "answered_uncertain"
          : outcome.delivery === "abandoned"
            ? "closed"
            : "answered";
      update(key, from, { state, notice: null, ...(state === "closed" ? { closedWhy: "undelivered" as const } : {}) });
    } else if (outcome.kind === "stale") {
      update(key, from, { state: "stale", notice: null });
    } else if (outcome.kind === "answered_elsewhere") {
      update(key, from, {
        state: "answered_elsewhere",
        notice: null,
        ...(outcome.answeredVia === undefined ? {} : { answeredVia: outcome.answeredVia }),
      });
    } else if (outcome.kind === "invalidated") {
      update(key, from, { state: "closed", closedWhy: "withdrawn", notice: null });
    } else if (outcome.kind === "expired") {
      update(key, from, { state: "expired", notice: null });
    } else {
      const reason = outcome.kind === "refused" ? `${outcome.status} ${outcome.message}` : outcome.message;
      const notice: Notice = {
        key: outcome.kind === "invalid_value" ? "question.invalid" : "question.failed",
        values: { reason },
      };
      update(key, from, { state: "pending", notice });
    }
  };

  return {
    cards: (): QuestionCardView[] => [...held.values()],
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    /**
     * The open questions of the room's attention read. A new one becomes a card; a card the read dropped
     * while it still took input is checked, not removed.
     */
    sync(open: readonly ChoiceQuestion[]): void {
      const present = new Set(open.map(keyOf));
      let added = false;
      for (const spec of open) {
        const key = keyOf(spec);
        if (held.has(key)) continue;
        held.set(key, { key, spec, selectedIndex: null, state: "pending", notice: null });
        added = true;
      }
      if (added) changed();
      for (const card of [...held.values()]) {
        if (!present.has(card.key) && card.state === "pending") void check(card.key, "pending");
      }
    },
    select(key: string, index: number): void {
      const card = held.get(key);
      if (card?.state !== "pending" || index < 0 || index >= card.spec.options.length) return;
      update(key, "pending", { selectedIndex: index, notice: null });
    },
    async submit(key: string): Promise<void> {
      const card = held.get(key);
      if (card?.state !== "pending" || card.selectedIndex === null) return;
      update(key, "pending", { state: "submitting", notice: null });
      try {
        settleAnswer(key, await answerQuestion(deps.api, card.spec, card.selectedIndex));
      } catch (error) {
        // No answer arrived: the claim may have happened, so the status decides and nothing is sent twice blindly.
        const sent = update(key, "submitting", { state: "checking", notice: null });
        if (!sent) return;
        try {
          settle(key, "checking", await readQuestionStatus(deps.api, card.spec.id));
          if (held.get(key)?.state === "pending") update(key, "pending", { notice: failed(error, "question.failed") });
        } catch {
          update(key, "checking", { state: "pending", notice: failed(error, "question.failed") });
        }
      }
      if (alive) deps.refresh();
    },
    retryCheck(key: string): Promise<void> {
      return check(key, "checking");
    },
    /** "Got it": a read-only card leaves the room. */
    dismiss(key: string): void {
      const card = held.get(key);
      if (card === undefined || isOpen(card.state) || card.state === "checking") return;
      held.delete(key);
      changed();
    },
    dispose(): void {
      alive = false;
      listeners.clear();
    },
  };
}

export type QuestionDeck = ReturnType<typeof createQuestionDeck>;
