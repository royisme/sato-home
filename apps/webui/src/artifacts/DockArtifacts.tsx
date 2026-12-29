// The dock's Artifacts tab (k-artifacts-2): the open room's files and widgets as rows, one opened in place with
// the page's viewer. It reads when the tab opens and when the room gets a new line. A widget's prompt goes the
// room's composer path, as inline; an HTML file's page sends nothing.
//
// Callers: `dock/ArtifactDock.tsx`. A test renders `DockArtifactsView` per state.
import { createEffect, createSignal, For, Match, Show, Switch } from "solid-js";
import type { ChatApiDeps } from "../api";
import { LibraryError, LibraryLoading } from "../LibraryParts";
import { openLibraryHash } from "../route";
import { type Locale, ourText } from "../text";
import { Button, ChevronLeft } from "../ui";
import { ArtifactContent } from "./ArtifactContent";
import { ArtifactName, ArtifactVisual } from "./ArtifactParts";
import type { Artifact } from "./artifactsApi";
import { type Content, createContent } from "./content";
import { createList, type ListLoad } from "./listRead";
import { ageOf, foldersShown, subOf } from "./model";

export function DockArtifactsView(props: {
  locale: Locale;
  load: ListLoad;
  /** The opened artifact's id, or null for the list. */
  openId: string | null;
  content: Content;
  now: number;
  fileUrl: (path: string) => string;
  onOpen: (id: string | null) => void;
  onOpenPage: (id: string) => void;
  onRetryList: () => void;
  onRetryContent: () => void;
  onRefuse: () => void;
  onSendPrompt?: (text: string) => void;
}) {
  const items = () => (props.load.kind === "ready" ? props.load.list.items : []);
  const failed = () => (props.load.kind === "failed" ? props.load.reason : undefined);
  const folders = () => foldersShown(items());
  const folder = (item: Artifact) => folders().get(item.id) ?? "";
  const opened = () => items().find((item) => item.id === props.openId);
  const goneItem = (id: string): Artifact => ({ id, kind: "html", title: "", at: 0, conv: null, space: null });
  const content = (item: Artifact, shown: Content) => (
    <ArtifactContent
      item={item}
      content={shown}
      locale={props.locale}
      fileUrl={props.fileUrl}
      onRetry={props.onRetryContent}
      onRefuse={props.onRefuse}
      onSendPrompt={item.kind === "file" ? undefined : props.onSendPrompt}
    />
  );
  return (
    <div class="dock-artifacts">
      <Switch>
        <Match when={props.load.kind === "loading"}>
          <LibraryLoading locale={props.locale} />
        </Match>
        <Match when={failed()}>
          {(reason) => <LibraryError locale={props.locale} reason={reason()} onRetry={props.onRetryList} />}
        </Match>
        <Match when={props.openId}>
          {(id) => (
            <>
              <div class="artifacts-dock-bar">
                <button
                  type="button"
                  class="webui-lib-back"
                  style={{ "margin-inline-start": "-8px" }}
                  onClick={() => props.onOpen(null)}
                >
                  <ChevronLeft aria-hidden="true" />
                  <span>{ourText(props.locale, "artifacts.allInRoom")}</span>
                </button>
                <Show when={opened()}>
                  <Button variant="ghost" size="sm" onClick={() => props.onOpenPage(id())}>
                    {ourText(props.locale, "artifacts.openPage")}
                  </Button>
                </Show>
              </div>
              <Show when={opened()} fallback={content(goneItem(id()), { kind: "gone" })}>
                {(item) => (
                  <>
                    <h2 class="artifacts-dock-title" dir="auto">
                      <ArtifactName folder={folder(item())} title={item().title} />
                    </h2>
                    <div class="artifacts-view">{content(item(), props.content)}</div>
                  </>
                )}
              </Show>
            </>
          )}
        </Match>
        <Match when={items().length === 0}>
          <p class="dock-note">{ourText(props.locale, "dock.artifacts.empty")}</p>
        </Match>
        <Match when={items().length > 0}>
          <div class="artifacts-dock-list">
            <For each={items()} keyed={(item) => item.id}>
              {(item) => (
                <button type="button" class="artifacts-dock-row" onClick={() => props.onOpen(item().id)}>
                  <ArtifactVisual item={item()} fileUrl={props.fileUrl} />
                  <span class="webui-lib-row-text">
                    <span class="webui-lib-row-title" dir="auto" title={`${folder(item())}${item().title}`}>
                      <ArtifactName folder={folder(item())} title={item().title} />
                    </span>
                    <span class="webui-lib-row-sub" dir="auto">
                      {subOf(item(), folder(item()), props.locale)}
                    </span>
                  </span>
                  <span class="artifacts-cell" data-number>
                    {ageOf(item().at, props.now, props.locale)}
                  </span>
                </button>
              )}
            </For>
          </div>
        </Match>
      </Switch>
    </div>
  );
}

export function DockArtifacts(props: {
  deps: ChatApiDeps;
  fileUrl: (path: string) => string;
  conv: string;
  /** The seq of the room's newest line: a new one reads the list again. */
  lastSeq: number;
  locale: Locale;
  /** The widget line a room's Expand asked for. */
  selectedSeq: number | null;
  onClearSelected: () => void;
  onSendPrompt?: (text: string) => void;
}) {
  const list = createList(
    props.deps,
    () => String(props.lastSeq),
    () => props.conv,
  );
  const [picked, setPicked] = createSignal<string | null>(null);
  const openId = () => (props.selectedSeq === null ? picked() : `w:${props.selectedSeq}`);
  // Another room starts at its list.
  createEffect(
    () => props.conv,
    () => {
      setPicked(null);
    },
  );
  const item = () => {
    const load = list.load();
    return load.kind === "ready" ? load.list.items.find((each) => each.id === openId()) : undefined;
  };
  const opened = createContent(props.deps, item);
  return (
    <DockArtifactsView
      locale={props.locale}
      load={list.load()}
      openId={openId()}
      content={opened.content()}
      now={Date.now()}
      fileUrl={props.fileUrl}
      onOpen={(id) => {
        setPicked(id);
        props.onClearSelected();
      }}
      onOpenPage={(id) => openLibraryHash("artifacts", id)}
      onRetryList={list.retry}
      onRetryContent={opened.retry}
      onRefuse={opened.refuse}
      onSendPrompt={props.onSendPrompt}
    />
  );
}
