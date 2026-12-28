// A task's tool stream as a disclosure (k-execstream-1): closed by default, it reads
// `GET /api/tasks/:id/stream` when opened (and again on Refresh) and shows one row per call, approval,
// finding or result with its status, name, duration and one-line summary. Read-only: no row acts on the
// task. A newer read or closing the panel drops a slower answer (the generation check), and an answer
// after unmount is ignored.
//
// Callers: `WaitingGroup.tsx` under each waiting task and approval. A test renders `TaskStreamBody` per state.
import { Dynamic } from "@solidjs/web";
import { createSignal, For, Match, onCleanup, Show, Switch } from "solid-js";
import type { ChatApiDeps } from "./api";
import { reasonOf } from "./chatStore";
import {
  fetchTaskStream,
  formatDuration,
  itemName,
  streamText,
  type TaskStreamView,
  type ToolStreamItem,
} from "./taskStreamApi";
import type { Locale } from "./text";
import { toolIcon } from "./toolIcon";
import { Button, ChevronDown, Hand, TriangleAlert } from "./ui";

/** A row's icon: a call that failed or waits says so, else its tool's; a finding or a result has none. */
function RowIcon(props: { item: ToolStreamItem }) {
  const icon = () => {
    const { item } = props;
    if (item.status === "error") return TriangleAlert;
    if (item.status === "waiting") return Hand;
    if (item.tool === undefined || item.kind === "finding" || item.kind === "result") return undefined;
    return toolIcon(item.tool, item.summary);
  };
  return <Dynamic component={icon()} />;
}

/** What the panel shows: a read in flight, a failed read with its reason, a task that is gone, or the stream. */
export type StreamState =
  | { kind: "loading" }
  | { kind: "failed"; reason: string }
  | { kind: "gone" }
  | { kind: "ready"; view: TaskStreamView };

export function TaskStream(props: { locale: Locale; deps: ChatApiDeps; taskId: string }) {
  const [open, setOpen] = createSignal(false);
  const [state, setState] = createSignal<StreamState>({ kind: "loading" });
  let generation = 0;
  onCleanup(() => {
    generation += 1;
  });
  const read = async () => {
    generation += 1;
    const mine = generation;
    setState({ kind: "loading" });
    try {
      const view = await fetchTaskStream(props.deps, props.taskId);
      if (mine === generation) setState(view === null ? { kind: "gone" } : { kind: "ready", view });
    } catch (error) {
      if (mine === generation) setState({ kind: "failed", reason: reasonOf(error) });
    }
  };
  const toggle = () => {
    const next = !open();
    setOpen(next);
    if (next) void read();
    else generation += 1;
  };
  return (
    <div class="webui-task-stream">
      <Button
        variant="ghost"
        size="sm"
        type="button"
        class="webui-task-stream-toggle"
        aria-expanded={open() ? "true" : "false"}
        onClick={toggle}
      >
        <ChevronDown aria-hidden="true" class="ha-disclosure" />
        {streamText(props.locale, "title")}
      </Button>
      <Show when={open()}>
        <TaskStreamBody locale={props.locale} state={state()} onRefresh={() => void read()} />
      </Show>
    </div>
  );
}

/** The opened panel for one state; Refresh reads the stream again. */
export function TaskStreamBody(props: { locale: Locale; state: StreamState; onRefresh: () => void }) {
  const text = (key: Parameters<typeof streamText>[1], values?: Record<string, string>) =>
    streamText(props.locale, key, values);
  const ready = () => (props.state.kind === "ready" ? props.state.view : undefined);
  return (
    <div class="webui-task-stream-body">
      <Switch>
        <Match when={props.state.kind === "loading"}>
          <p class="webui-task-stream-note" role="status">
            {text("loading")}
          </p>
        </Match>
        <Match when={props.state.kind === "failed" ? props.state.reason : undefined}>
          {(reason) => (
            <p class="webui-task-stream-note" role="alert">
              {text("failed", { reason: reason() })}
            </p>
          )}
        </Match>
        <Match when={props.state.kind === "gone"}>
          <p class="webui-task-stream-note">{text("gone")}</p>
        </Match>
        <Match when={ready()}>
          {(view) => (
            <>
              <Show when={view().pendingTool}>
                {(pending) => (
                  <p class="webui-task-stream-note" data-status="waiting">
                    {text("open", { time: formatDuration(pending().elapsedMs), tool: pending().tool })}
                  </p>
                )}
              </Show>
              <Show when={view().items.length > 0} fallback={<p class="webui-task-stream-note">{text("empty")}</p>}>
                <ol class="webui-task-stream-list">
                  <For each={view().items} keyed={(item) => `${item.seq}:${item.id}`}>
                    {(item) => (
                      <li class="webui-task-stream-row" data-status={item().status}>
                        <span class="webui-task-stream-icon">
                          <RowIcon item={item()} />
                        </span>
                        <span class="webui-task-stream-status">{text(`status.${item().status}`)}</span>
                        <span class="webui-task-stream-name">{itemName(props.locale, item())}</span>
                        <Show when={item().durationMs}>
                          {(ms) => <span class="webui-task-stream-time">{formatDuration(ms())}</span>}
                        </Show>
                        <span class="webui-task-stream-summary" dir="auto">
                          {item().summary}
                        </span>
                      </li>
                    )}
                  </For>
                </ol>
              </Show>
            </>
          )}
        </Match>
      </Switch>
      <Show when={props.state.kind !== "loading"}>
        <Button variant="outline" size="sm" type="button" onClick={() => props.onRefresh()}>
          {text("refresh")}
        </Button>
      </Show>
    </div>
  );
}
