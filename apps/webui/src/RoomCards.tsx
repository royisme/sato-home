// What waits for the owner in one room (k-webui-1, 12f), after its last line: openbot's
// `ApprovalCard` per pending approval, its command block holding the request's summary, Deny and
// Allow through the approval route and both disabled while the answer is in flight. An answered one
// leaves; `Timeline.tsx` keeps its card among the lines. A `stale` or
// `expired` answer shows here, and the attention is read again. A single-choice question (evo-a2) is a
// `QuestionCard` with its options and "Submit answer" through the question route, kept by the room's
// `questionDeck` after it leaves the attention; any other question stays openbot's card with no buttons.
//
// Callers: `Timeline.tsx`, at the end of the room's lines.
import { createEffect, createSignal, For, Match, onCleanup, Show, Switch } from "solid-js";
import type { Chat } from "./App";
import type { ApprovalDecision, AskingRequest } from "./api";
import { choiceOf } from "./api-questions";
import { forRoom } from "./attention";
import { reasonOf } from "./chatStore";
import { ApprovalCard, UiBlockCard } from "./conversation/Cards";
import { QuestionCard } from "./QuestionCard";
import { createQuestionDeck, showsTextHint } from "./questionDeck";
import { ourText } from "./text";
import type { AgentApproval } from "./ui";

/** A request as openbot's command approval: the summary is the command the card shows. */
function approvalOf(request: AskingRequest): AgentApproval {
  return {
    requestId: request.id,
    agentId: request.conv ?? "",
    threadId: request.task,
    turnId: "",
    kind: "command",
    command: request.summary,
    cwd: null,
    reason: null,
    grantRoot: null,
    permissions: null,
  };
}

export function RoomCards(props: {
  chat: Pick<Chat, "locale" | "state" | "answer" | "questionDeps" | "refresh">;
  conv: string;
}) {
  const requests = () => {
    const attention = props.chat.state().attention;
    return attention === null ? [] : forRoom(attention, props.conv);
  };
  const choices = () => requests().flatMap((request) => choiceOf(request) ?? []);
  const others = () => requests().filter((request) => choiceOf(request) === undefined);
  // One deck per mounted room: its cards end with the room, as the owner switching rooms expects.
  const deck = createQuestionDeck({ api: props.chat.questionDeps, refresh: () => props.chat.refresh() });
  deck.sync(choices());
  const [cards, setCards] = createSignal(deck.cards(), { equals: false });
  onCleanup(deck.subscribe(() => setCards(deck.cards())));
  onCleanup(() => deck.dispose());
  // Syncs the deck with the attention the store holds; a card the read dropped is checked, not unmounted.
  createEffect(choices, (open) => deck.sync(open));
  return (
    <>
      <For each={others()} keyed={(request) => request.id}>
        {(request) => {
          const [notice, setNotice] = createSignal<string | null>(null);
          let live = true;
          onCleanup(() => {
            live = false;
          });
          // Returning true after disposal also prevents ApprovalCard from resetting its busy state.
          const decide = async (decision: ApprovalDecision): Promise<boolean> => {
            setNotice(null);
            try {
              const result = await props.chat.answer(request(), decision);
              if (!live || result === "applied") return true;
              setNotice(ourText(props.chat.locale, result === "stale" ? "approval.stale" : "approval.expired"));
            } catch (error) {
              if (!live) return true;
              setNotice(ourText(props.chat.locale, "approval.failed", { reason: reasonOf(error) }));
            }
            return false;
          };
          return (
            <div class="virtual-chat-row webui-room-card">
              <Switch>
                <Match when={request().kind !== "question"}>
                  <ApprovalCard
                    approval={approvalOf(request())}
                    onApprove={() => decide("allow")}
                    onReject={() => decide("deny")}
                  />
                </Match>
                <Match when={request().kind === "question"}>
                  <UiBlockCard
                    class="approval-card"
                    status="pending"
                    title={request().summary}
                    subtitle={ourText(props.chat.locale, "question.answer")}
                  />
                </Match>
              </Switch>
              <Show when={notice()}>
                {(text) => (
                  <p class="chat-action-marker webui-inline-notice" role="status">
                    {text()}
                  </p>
                )}
              </Show>
            </div>
          );
        }}
      </For>
      <For each={cards()} keyed={(card) => card.key}>
        {(card) => (
          <div class="virtual-chat-row webui-room-card">
            <QuestionCard
              locale={props.chat.locale}
              card={card()}
              showHint={showsTextHint(cards())}
              onSelect={(index) => deck.select(card().key, index)}
              onSubmit={() => void deck.submit(card().key)}
              onDismiss={() => deck.dismiss(card().key)}
              onRetryCheck={() => void deck.retryCheck(card().key)}
              onReload={() => props.chat.refresh()}
            />
          </div>
        )}
      </For>
    </>
  );
}
