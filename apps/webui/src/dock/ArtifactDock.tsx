// The room's right-hand Artifact Dock (k-webui-artifact-1), after Alma's side panel: four tabs (Artifacts, Files,
// Tasks, Space) in a drawer at the room's right whose left edge drags its width between 320 and 680 px (default
// 400, kept in `localStorage` under `ha:dock-width`; the separator also takes ArrowLeft and ArrowRight). The
// Space tab is `RoomDetails` as it was. Escape closes it unless something inside took the key; under 760 px of
// room it lies over the room's right side, and on a phone it covers the room (`dock.css`).
//
// Callers: `Room.tsx`, while the hash says the room's details are open. A test renders it on the server.
import { createEffect, createSignal, For, Match, Switch } from "solid-js";
import type { Chat } from "../App";
import type { ChatLine } from "../api";
import { DockArtifacts } from "../artifacts/DockArtifacts";
import { pageStorage } from "../pins";
import { RoomDetails } from "../RoomDetails";
import { type Locale, ourText, type TextKey } from "../text";
import { type AgentProfile, IconButton, X } from "../ui";
import { FilesTab } from "./FilesTab";
import { TasksTab } from "./TasksTab";

export type DockTab = "artifacts" | "files" | "tasks" | "space";
export const DOCK_TABS: readonly DockTab[] = ["artifacts", "files", "tasks", "space"];

/** The dock's width bounds and default, in px, the key its width is kept under, and one arrow key's step. */
export const DOCK_MIN = 320;
export const DOCK_MAX = 680;
export const DOCK_DEFAULT = 400;
export const DOCK_WIDTH_KEY = "ha:dock-width";
const STEP = 16;

/** A width inside the bounds; anything not a finite number is the default. */
export const clampDockWidth = (width: number): number =>
  Number.isFinite(width) ? Math.min(DOCK_MAX, Math.max(DOCK_MIN, Math.round(width))) : DOCK_DEFAULT;

/** The kept width, clamped; none kept (or no storage) is the default. */
export function savedDockWidth(storage: Pick<Storage, "getItem"> | undefined): number {
  const raw = storage?.getItem(DOCK_WIDTH_KEY);
  return raw === null || raw === undefined ? DOCK_DEFAULT : clampDockWidth(Number(raw));
}

const TAB_KEYS: Record<DockTab, TextKey> = {
  artifacts: "dock.tab.artifacts",
  files: "dock.tab.files",
  tasks: "dock.tab.tasks",
  space: "dock.tab.space",
};
const tabKey = (tab: DockTab): TextKey => TAB_KEYS[tab];

/** The dock's tab strip: one tab per section, the open one selected and the only one in the Tab order. */
export function DockTabStrip(props: { locale: Locale; tab: DockTab; onTabChange: (tab: DockTab) => void }) {
  return (
    <div class="artifact-dock-tabs" role="tablist" aria-label={ourText(props.locale, "dock.tabs")}>
      <For each={DOCK_TABS}>
        {(each) => (
          <button
            type="button"
            role="tab"
            id={`dock-tab-${each}`}
            class="artifact-dock-tab"
            aria-selected={props.tab === each ? "true" : "false"}
            aria-controls="dock-panel"
            tabindex={props.tab === each ? 0 : -1}
            onClick={() => props.onTabChange(each)}
          >
            {ourText(props.locale, tabKey(each))}
          </button>
        )}
      </For>
    </div>
  );
}

export function ArtifactDock(props: {
  chat: Chat;
  conv: string;
  agent: AgentProfile;
  lines: readonly ChatLine[];
  activeTab?: DockTab;
  selectedArtifactSeq?: number | null;
  onTabChange: (tab: DockTab) => void;
  /** Forgets the widget a line's Expand asked for, once the owner moves on from it. */
  onClearArtifact: () => void;
  onClose: () => void;
  onSendPrompt?: (text: string) => void;
}) {
  const locale: Locale = props.chat.locale;
  const tab = () => props.activeTab ?? "artifacts";
  const [width, setWidth] = createSignal(savedDockWidth(pageStorage()));
  const keep = (next: number) => {
    const clamped = clampDockWidth(next);
    setWidth(clamped);
    try {
      pageStorage()?.setItem(DOCK_WIDTH_KEY, String(clamped));
    } catch {
      // A full or refused storage keeps the width for this page only.
    }
  };

  // Syncs with the window: Escape closes the dock unless something inside took it (a picker, a field).
  createEffect(
    () => props.conv,
    () => {
      const onKey = (event: KeyboardEvent) => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        event.preventDefault();
        props.onClose();
      };
      window.addEventListener("keydown", onKey);
      return () => window.removeEventListener("keydown", onKey);
    },
  );

  /** The drag: the dock widens as the pointer moves left of where it went down. */
  const startDrag = (event: PointerEvent) => {
    const handle = event.currentTarget;
    if (!(handle instanceof HTMLElement)) return;
    const startX = event.clientX;
    const startWidth = width();
    handle.setPointerCapture(event.pointerId);
    const move = (next: PointerEvent) => setWidth(clampDockWidth(startWidth + startX - next.clientX));
    const end = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", end);
      handle.removeEventListener("pointercancel", end);
      keep(width());
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", end);
    handle.addEventListener("pointercancel", end);
  };
  const onHandleKey = (event: KeyboardEvent) => {
    if (event.key === "ArrowLeft") keep(width() + STEP);
    else if (event.key === "ArrowRight") keep(width() - STEP);
    else return;
    event.preventDefault();
  };

  return (
    <aside class="artifact-dock" aria-label={ourText(locale, "dock.label")} style={{ "--dock-width": `${width()}px` }}>
      {/* biome-ignore lint/a11y/useSemanticElements: a focusable vertical splitter has no native element. */}
      <div
        class="artifact-dock-handle"
        role="separator"
        tabindex="0"
        aria-orientation="vertical"
        aria-label={ourText(locale, "dock.resize")}
        aria-valuemin={DOCK_MIN}
        aria-valuemax={DOCK_MAX}
        aria-valuenow={width()}
        onPointerDown={startDrag}
        onKeyDown={onHandleKey}
      />
      <header class="artifact-dock-head">
        <DockTabStrip locale={locale} tab={tab()} onTabChange={props.onTabChange} />
        <IconButton variant="ghost" size="icon" label={ourText(locale, "dock.close")} onClick={() => props.onClose()}>
          <X aria-hidden="true" />
        </IconButton>
      </header>
      <div class="artifact-dock-body" id="dock-panel" role="tabpanel" aria-labelledby={`dock-tab-${tab()}`}>
        <Switch>
          <Match when={tab() === "artifacts"}>
            <DockArtifacts
              deps={props.chat.questionDeps}
              fileUrl={(path) => props.chat.api.fileUrl(path)}
              conv={props.conv}
              lastSeq={props.lines.at(-1)?.seq ?? 0}
              locale={locale}
              selectedSeq={props.selectedArtifactSeq ?? null}
              onClearSelected={props.onClearArtifact}
              onSendPrompt={props.onSendPrompt}
            />
          </Match>
          <Match when={tab() === "files"}>
            <FilesTab locale={locale} deps={props.chat.questionDeps} conv={props.conv} />
          </Match>
          <Match when={tab() === "tasks"}>
            <TasksTab locale={locale} deps={props.chat.questionDeps} conv={props.conv} />
          </Match>
          <Match when={tab() === "space"}>
            <RoomDetails chat={props.chat} conv={props.conv} agent={props.agent} />
          </Match>
        </Switch>
      </div>
    </aside>
  );
}
