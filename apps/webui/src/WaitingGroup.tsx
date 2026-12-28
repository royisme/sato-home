// The sidebar's waiting group (k-webui-1, 12b) on openbot's waiting-group classes, for what no listed room shows
// (k-webui-shell-1; the others are "[Needs you]" on their row): an approval with Deny and Allow through the
// approval route, a question opening its room, and every task in `needs_attention` with its objective and no button. Openbot's own `SidebarWaitingGroup` lists
// whole chats and has no decision buttons, so this group is ours. Each approval and task carries its
// read-only tool stream, closed by default (k-execstream-1); it reads with the page's question deps (the
// same fetch and token).
//
// Callers: `Sidebar.tsx`, above the spaces.
import { createSignal, For, Match, Show, Switch } from "solid-js";
import type { Chat } from "./App";
import type { ApprovalDecision, AskingRequest, WaitingTask } from "./api";
import { type WaitingItem, waitingItems } from "./attention";
import { reasonOf } from "./chatStore";
import { openRoomHash } from "./route";
import { TaskStream } from "./TaskStream";
import { ourText } from "./text";
import { Button, useText } from "./ui";

export function WaitingGroup(props: { chat: Chat }) {
  const { t } = useText();
  const items = () => {
    const { attention, threads, threadsError } = props.chat.state();
    // While the first list is on its way nobody knows which requests have a room.
    if (attention === null || (threads === null && threadsError === null)) return [];
    return waitingItems(attention, threads?.map((thread) => thread.conv) ?? []);
  };
  const threadName = (conv: string | null): string =>
    props.chat.state().threads?.find((thread) => thread.conv === conv)?.name ?? "";
  return (
    <Show when={items().length > 0}>
      <section
        class="sidebar-chat-group sidebar-waiting-group"
        aria-label={t("sidebar.waiting.label", { count: items().length })}
      >
        <header>
          <h2 class="sidebar-waiting-group-title">
            {t("sidebar.waiting.title")}{" "}
            <span class="sidebar-waiting-group-count" aria-hidden="true">
              {items().length}
            </span>
          </h2>
        </header>
        <For each={items()} keyed={itemKey}>
          {(item) => (
            <Switch>
              <Match when={item().kind === "approval" ? requestOf(item()) : undefined}>
                {(request) => <ApprovalItem chat={props.chat} request={request()} />}
              </Match>
              <Match when={item().kind === "question" ? requestOf(item()) : undefined}>
                {(request) => <QuestionItem request={request()} />}
              </Match>
              <Match when={item().kind === "task" ? taskOf(item()) : undefined}>
                {(task) => <TaskItem chat={props.chat} task={task()} room={threadName(task().conv)} />}
              </Match>
            </Switch>
          )}
        </For>
      </section>
    </Show>
  );
}

/** One item's key: a request or a task keeps its row (and its inline notice) across reads. */
const itemKey = (item: WaitingItem): string =>
  item.kind === "task" ? `task:${item.task.id}` : `request:${item.request.id}`;
const requestOf = (item: WaitingItem): AskingRequest | undefined => (item.kind === "task" ? undefined : item.request);
const taskOf = (item: WaitingItem): WaitingTask | undefined => (item.kind === "task" ? item.task : undefined);

/** One approval: its summary, Deny and Allow; the answer's outcome inline. */
function ApprovalItem(props: { chat: Chat; request: AskingRequest }) {
  const { t } = useText();
  const [busy, setBusy] = createSignal(false);
  const [notice, setNotice] = createSignal<string | null>(null);
  const decide = async (decision: ApprovalDecision) => {
    setBusy(true);
    setNotice(null);
    try {
      const result = await props.chat.answer(props.request, decision);
      if (result !== "applied")
        setNotice(ourText(props.chat.locale, result === "stale" ? "approval.stale" : "approval.expired"));
    } catch (error) {
      setNotice(ourText(props.chat.locale, "approval.failed", { reason: reasonOf(error) }));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class="webui-waiting-item" data-kind="approval">
      <span class="webui-waiting-text">{props.request.summary}</span>
      <div class="webui-waiting-actions">
        <Button variant="secondary" size="sm" type="button" disabled={busy()} onClick={() => void decide("deny")}>
          {t("prompt.approval.deny")}
        </Button>
        <Button variant="default" size="sm" type="button" disabled={busy()} onClick={() => void decide("allow")}>
          {t("prompt.approval.allow")}
        </Button>
      </div>
      <Show when={notice()}>
        {(text) => (
          <p class="webui-inline-notice" role="status">
            {text()}
          </p>
        )}
      </Show>
      <TaskStream locale={props.chat.locale} deps={props.chat.questionDeps} taskId={props.request.task} />
    </div>
  );
}

/** One question: its summary; it opens its room, where the owner answers by typing. */
function QuestionItem(props: { request: AskingRequest }) {
  return (
    <Show
      when={props.request.conv}
      fallback={
        <div class="webui-waiting-item">
          <span class="webui-waiting-text">{props.request.summary}</span>
        </div>
      }
    >
      {(conv) => (
        <button type="button" class="webui-waiting-item webui-waiting-open" onClick={() => openRoomHash(conv())}>
          <span class="webui-waiting-text">{props.request.summary}</span>
        </button>
      )}
    </Show>
  );
}

/** One task that needs attention: its objective and its tool stream, no decision button. */
function TaskItem(props: { chat: Chat; task: WaitingTask; room: string }) {
  return (
    <div class="webui-waiting-item" data-kind="task">
      <span class="webui-waiting-room">{props.room || ourText(props.chat.locale, "task.waiting")}</span>
      <span class="webui-waiting-text">{props.task.objective}</span>
      <TaskStream locale={props.chat.locale} deps={props.chat.questionDeps} taskId={props.task.id} />
    </div>
  );
}
