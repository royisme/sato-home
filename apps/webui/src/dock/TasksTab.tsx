// The dock's Tasks tab (k-webui-artifact-1): the room's recent tasks, active first, each with its state badge,
// objective, executor and time, and its tool stream (`TaskStream`) as an inline disclosure. Read when the tab
// opens and again on Refresh; read-only.
//
// Callers: `ArtifactDock.tsx`. A test renders `TasksView` per state on the server.
import { createEffect, createSignal, For, onCleanup, Show } from "solid-js";
import type { ChatApiDeps } from "../api";
import { reasonOf } from "../chatStore";
import { TaskStream } from "../TaskStream";
import { type Locale, ourText } from "../text";
import { Button, RefreshCw } from "../ui";
import { type Load, Loaded } from "./FilesTab";
import { fetchTasks, type WorkspaceTask } from "./workspaceApi";

/** A task's time as the row shows it: month, day and time in the app's locale. */
export const taskTime = (at: number, locale: Locale): string =>
  new Date(at).toLocaleString(locale === "zh" ? "zh-CN" : "en", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

export function TasksView(props: { locale: Locale; deps: ChatApiDeps; tasks: Load<WorkspaceTask[]> }) {
  return (
    <Loaded load={props.tasks} locale={props.locale}>
      {(tasks: WorkspaceTask[]) => (
        <Show when={tasks.length > 0} fallback={<p class="dock-note">{ourText(props.locale, "dock.tasks.empty")}</p>}>
          <ul class="dock-tasks">
            <For each={tasks} keyed={(task) => task.id}>
              {(task) => (
                <li class="dock-task">
                  <div class="dock-task-head">
                    <span class="dock-badge" data-state={task().state}>
                      {task().state}
                    </span>
                    <span class="dock-task-meta">
                      {task().executor} · {taskTime(task().updatedAt, props.locale)}
                    </span>
                  </div>
                  <p class="dock-task-objective" dir="auto">
                    {task().objective}
                  </p>
                  <TaskStream locale={props.locale} deps={props.deps} taskId={task().id} />
                </li>
              )}
            </For>
          </ul>
        </Show>
      )}
    </Loaded>
  );
}

export function TasksTab(props: { locale: Locale; deps: ChatApiDeps; conv: string }) {
  const [tasks, setTasks] = createSignal<Load<WorkspaceTask[]>>({ kind: "loading" });
  const [round, setRound] = createSignal(0);
  let generation = 0;
  onCleanup(() => {
    generation += 1;
  });
  createEffect(
    () => [props.conv, round()] as const,
    ([conv]) => {
      generation += 1;
      const mine = generation;
      setTasks({ kind: "loading" });
      fetchTasks(props.deps, conv).then(
        (value) => mine === generation && setTasks({ kind: "ready", value }),
        (error) => mine === generation && setTasks({ kind: "failed", reason: reasonOf(error) }),
      );
    },
  );
  return (
    <div class="dock-tasks-tab">
      <div class="dock-toolbar">
        <Button variant="ghost" size="sm" type="button" onClick={() => setRound(round() + 1)}>
          <RefreshCw aria-hidden="true" />
          {ourText(props.locale, "dock.refresh")}
        </Button>
      </div>
      <TasksView locale={props.locale} deps={props.deps} tasks={tasks()} />
    </div>
  );
}
