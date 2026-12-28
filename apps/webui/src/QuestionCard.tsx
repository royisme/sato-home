// One single-choice question card of a room (evo-a2, dev guide 7.4) on openbot's `UiBlockCard` and its
// `ui-block-option` rows: the amber "Waiting on you" chip, one radio per option and the primary "Submit answer"
// button, never Allow or Deny. A card the deck keeps after its question ended is read-only and shows how it ended
// beside "Got it". The state lives in `questionDeck.ts`; this file only draws a view and forwards the owner's
// choices.
//
// Callers: `RoomCards.tsx`. A test mocks this module to read the props `RoomCards` gives it.

import { createUniqueId, For, Show } from "solid-js";
import { UiBlockCard } from "./conversation/Cards";
import type { CardState, QuestionCardView } from "./questionDeck";
import { type Locale, ourText } from "./text";
import { Button, Kbd, type UiBlockStatus } from "./ui";

export type QuestionCardProps = {
  locale: Locale;
  card: QuestionCardView;
  /** D6 = a: true only when this is the room's one open question. */
  showHint: boolean;
  onSelect(index: number): void;
  onSubmit(): void;
  onDismiss(): void;
  onRetryCheck(): void;
  onReload(): void;
};

const BLOCK_STATUS: Record<CardState, UiBlockStatus> = {
  pending: "pending",
  submitting: "pending",
  checking: "pending",
  answered: "answered",
  answered_uncertain: "answered",
  answered_elsewhere: "answered",
  expired: "expired",
  closed: "closed",
  stale: "closed",
};

const letter = (index: number): string => String.fromCharCode(65 + index);

/** The words that say how a read-only card ended. */
function outcomeOf(props: QuestionCardProps): string | undefined {
  const { card, locale } = props;
  if (card.state === "answered") return ourText(locale, "question.submitted");
  if (card.state === "answered_uncertain") return ourText(locale, "question.uncertain");
  if (card.state === "answered_elsewhere")
    return card.answeredVia === undefined
      ? ourText(locale, "question.answeredAlready")
      : ourText(locale, "question.elsewhere", { via: ourText(locale, `question.via.${card.answeredVia}`) });
  if (card.state === "expired") return ourText(locale, "question.expired");
  if (card.state === "stale") return ourText(locale, "question.stale");
  if (card.state === "closed")
    return ourText(locale, card.closedWhy === "undelivered" ? "question.undelivered" : "question.withdrawn");
  return undefined;
}

export function QuestionCard(props: QuestionCardProps) {
  const name = createUniqueId();
  const text = (key: Parameters<typeof ourText>[1], values?: Record<string, string>) =>
    ourText(props.locale, key, values);
  const rows = () => props.card.spec.options.map((label, index) => ({ index, label }));
  const editable = () => props.card.state === "pending";
  const open = () => editable() || props.card.state === "submitting";
  const settled = () => !open() && props.card.state !== "checking";
  const notice = () => {
    const current = props.card.notice;
    return current === null ? undefined : text(current.key, current.values);
  };
  // A key press on the group picks the option of that letter, so the letter on the row is a true signifier.
  const onKey = (event: KeyboardEvent) => {
    if (!editable() || event.metaKey || event.ctrlKey || event.altKey) return;
    const index = event.key.length === 1 ? event.key.toUpperCase().charCodeAt(0) - 65 : -1;
    if (index >= 0 && index < props.card.spec.options.length) props.onSelect(index);
  };
  return (
    <div class="question-card-wrap">
      <UiBlockCard
        class="approval-card question-card"
        status={BLOCK_STATUS[props.card.state]}
        title={props.card.spec.prompt}
        subtitle={props.card.state === "checking" ? text("question.checking") : undefined}
        waiting={props.card.state === "pending"}
        waitingLabel={text("question.waiting")}
        busy={props.card.state === "submitting"}
        outcome={outcomeOf(props)}
        error={props.card.state === "checking" ? undefined : notice()}
        actions={
          <Show when={open()}>
            <Button
              type="button"
              variant="default"
              size="sm"
              disabled={props.card.selectedIndex === null || !editable()}
              onClick={() => props.onSubmit()}
            >
              {text("question.submit")}
            </Button>
          </Show>
        }
      >
        <fieldset class="ui-block-options question-options" aria-label={text("question.options")} onKeyDown={onKey}>
          <For each={rows()} keyed={(row) => row.index}>
            {(row) => (
              <label
                class="ui-block-option"
                data-checked={props.card.selectedIndex === row().index ? "" : undefined}
                data-disabled={editable() ? undefined : ""}
              >
                <input
                  class="ui-block-option-input"
                  type="radio"
                  name={name}
                  checked={props.card.selectedIndex === row().index}
                  disabled={!editable()}
                  onChange={() => props.onSelect(row().index)}
                />
                <Kbd class="ui-block-option-key question-key">{letter(row().index)}</Kbd>
                <span class="question-dot" aria-hidden="true" />
                <span class="ui-block-option-label">{row().label}</span>
              </label>
            )}
          </For>
        </fieldset>
        <Show when={props.showHint && editable()}>
          <p class="question-hint">{text("question.hint")}</p>
        </Show>
      </UiBlockCard>
      <Show when={props.card.state === "checking" && notice()}>
        {(reason) => (
          <p class="chat-action-marker webui-inline-notice" role="alert">
            {reason()}{" "}
            <Button type="button" variant="ghost" size="sm" onClick={() => props.onRetryCheck()}>
              {text("question.retry")}
            </Button>
          </p>
        )}
      </Show>
      <Show when={settled()}>
        <div class="question-after">
          <Show when={props.card.state === "stale"}>
            <Button type="button" variant="secondary" size="sm" onClick={() => props.onReload()}>
              {text("question.reload")}
            </Button>
          </Show>
          <Button type="button" variant="ghost" size="sm" onClick={() => props.onDismiss()}>
            {text("question.dismiss")}
          </Button>
        </div>
      </Show>
    </div>
  );
}
