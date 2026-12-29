// The Artifacts page's list (k-artifacts-2): the title, the name, room and type filters, List or Grid, and the
// rows newest first, with the empty, no-match, loading and failed states.
//
// Callers: `ArtifactsPage.tsx`. A test renders it per state.
import { For, Match, Show, Switch } from "solid-js";
import { LibraryEmptyPanel, LibraryError, LibraryLoading, LibraryPageShell } from "../LibraryParts";
import { type Locale, ourText, type TextKey } from "../text";
import { IconButton, LayoutGrid, List, Search, ValuePicker } from "../ui";
import { ArtifactName, ArtifactVisual } from "./ArtifactParts";
import type { Artifact } from "./artifactsApi";
import type { ListLoad } from "./listRead";
import {
  type ArtifactKind,
  ageOf,
  type Filters,
  filterArtifacts,
  foldersShown,
  KINDS,
  NO_FILTERS,
  placeOf,
  roomsOf,
  sizeOf,
  subOf,
} from "./model";

export type ListLayout = "list" | "grid";

const TYPE_KEYS: Record<ArtifactKind | "all", TextKey> = {
  all: "artifacts.type.all",
  document: "artifacts.type.document",
  picture: "artifacts.type.picture",
  audio: "artifacts.type.audio",
  widget: "artifacts.type.widget",
  other: "artifacts.type.other",
};

type Shared = {
  locale: Locale;
  fileUrl: (path: string) => string;
  onOpen: (id: string) => void;
  folders: ReadonlyMap<string, string>;
  now: number;
};

function Row(props: Shared & { item: Artifact }) {
  const folder = () => props.folders.get(props.item.id) ?? "";
  return (
    <button
      type="button"
      class="webui-lib-row webui-lib-row-btn artifacts-row"
      onClick={() => props.onOpen(props.item.id)}
    >
      <ArtifactVisual item={props.item} fileUrl={props.fileUrl} />
      <span class="webui-lib-row-text">
        <span class="webui-lib-row-title" dir="auto" title={`${folder()}${props.item.title}`}>
          <ArtifactName folder={folder()} title={props.item.title} />
        </span>
        <span class="webui-lib-row-sub" dir="auto">
          {subOf(props.item, folder(), props.locale)}
        </span>
      </span>
      <span class="artifacts-cell">{placeOf(props.item, props.locale)}</span>
      <span class="artifacts-cell" data-number>
        {sizeOf(props.item)}
      </span>
      <span class="artifacts-cell" data-number data-when>
        {ageOf(props.item.at, props.now, props.locale)}
      </span>
    </button>
  );
}

function Tile(props: Shared & { item: Artifact }) {
  const folder = () => props.folders.get(props.item.id) ?? "";
  const under = () =>
    [placeOf(props.item, props.locale), ageOf(props.item.at, props.now, props.locale)].filter(Boolean).join(" · ");
  return (
    <button type="button" class="artifacts-tile" onClick={() => props.onOpen(props.item.id)}>
      <span class="artifacts-tile-face">
        <ArtifactVisual item={props.item} fileUrl={props.fileUrl} />
      </span>
      <span class="artifacts-tile-text">
        <span class="webui-lib-row-title" dir="auto" title={`${folder()}${props.item.title}`}>
          <ArtifactName folder={folder()} title={props.item.title} />
        </span>
        <span class="artifacts-cell">{under()}</span>
      </span>
    </button>
  );
}

export function ArtifactsList(props: {
  locale: Locale;
  load: ListLoad;
  filters: Filters;
  layout: ListLayout;
  now: number;
  fileUrl: (path: string) => string;
  onFilters: (filters: Filters) => void;
  onLayout: (layout: ListLayout) => void;
  onOpen: (id: string) => void;
  onRetry: () => void;
}) {
  const text = (key: TextKey, values?: Record<string, string>) => ourText(props.locale, key, values);
  const ready = () => (props.load.kind === "ready" ? props.load.list : undefined);
  const failed = () => (props.load.kind === "failed" ? props.load.reason : undefined);
  const items = () => ready()?.items ?? [];
  const folders = () => foldersShown(items());
  const shown = () => filterArtifacts(items(), props.filters, folders(), props.locale);
  const rooms = () => roomsOf(items(), props.locale);
  const narrow = (filters: Partial<Filters>) => props.onFilters({ ...props.filters, ...filters });
  const count = () =>
    shown().length === items().length
      ? text("artifacts.count", { n: String(items().length) })
      : text("artifacts.countOf", { shown: String(shown().length), all: String(items().length) });
  const layoutButton = (layout: ListLayout, label: TextKey, icon: typeof List) => (
    <IconButton label={text(label)} aria-pressed={props.layout === layout} onClick={() => props.onLayout(layout)}>
      {icon({ "aria-hidden": "true" })}
    </IconButton>
  );
  return (
    <LibraryPageShell class="artifacts-page" columnClass="webui-lib-column artifacts-column" view={props.layout}>
      <h1 class="webui-lib-title">{text("artifacts.title")}</h1>
      <p class="webui-lib-desc">{text("artifacts.description")}</p>
      <Switch>
        <Match when={props.load.kind === "loading"}>
          <LibraryLoading locale={props.locale} />
        </Match>
        <Match when={failed()}>
          {(reason) => <LibraryError locale={props.locale} reason={reason()} onRetry={props.onRetry} />}
        </Match>
        <Match when={ready() && items().length === 0}>
          <div class="webui-lib-block">
            <LibraryEmptyPanel title={text("artifacts.emptyTitle")} body={text("artifacts.emptyBody")} />
          </div>
        </Match>
        <Match when={ready()}>
          <div class="artifacts-filters">
            <div class="artifacts-filter-row">
              <label class="webui-search-box">
                <Search class="webui-search-icon" aria-hidden="true" />
                <input
                  class="webui-search-input"
                  type="search"
                  placeholder={text("artifacts.filterName")}
                  aria-label={text("artifacts.filterName")}
                  value={props.filters.query}
                  onInput={(event) => narrow({ query: event.currentTarget.value })}
                />
              </label>
              <ValuePicker
                label={text("artifacts.room")}
                value={props.filters.room}
                options={["", ...rooms()]}
                text={(room) => (room === "" ? text("artifacts.allRooms") : room)}
                onPick={(room) => narrow({ room })}
              />
              <div class="artifacts-views">
                {layoutButton("list", "artifacts.list", List)}
                {layoutButton("grid", "artifacts.grid", LayoutGrid)}
              </div>
            </div>
            <fieldset class="artifacts-kinds" aria-label={text("artifacts.type")}>
              <For each={["all", ...KINDS] as const}>
                {(kind) => (
                  <button
                    type="button"
                    class="ui-tabs-trigger"
                    aria-pressed={props.filters.kind === kind ? "true" : "false"}
                    onClick={() => narrow({ kind })}
                  >
                    {text(TYPE_KEYS[kind])}
                  </button>
                )}
              </For>
            </fieldset>
          </div>
          <div class="artifacts-result">
            <p class="artifacts-count" role="status" hidden={shown().length === 0}>
              {count()}
            </p>
            <Show
              when={shown().length > 0}
              fallback={
                <LibraryEmptyPanel
                  title={text("artifacts.noMatchTitle")}
                  body={text("artifacts.noMatchBody")}
                  action={{ label: text("artifacts.clearFilters"), onClick: () => props.onFilters(NO_FILTERS) }}
                />
              }
            >
              <Show
                when={props.layout === "grid"}
                fallback={
                  <div class="webui-lib-card">
                    <For each={shown()} keyed={(item) => item.id}>
                      {(item) => (
                        <Row
                          item={item()}
                          folders={folders()}
                          locale={props.locale}
                          fileUrl={props.fileUrl}
                          now={props.now}
                          onOpen={props.onOpen}
                        />
                      )}
                    </For>
                  </div>
                }
              >
                <div class="artifacts-grid">
                  <For each={shown()} keyed={(item) => item.id}>
                    {(item) => (
                      <Tile
                        item={item()}
                        folders={folders()}
                        locale={props.locale}
                        fileUrl={props.fileUrl}
                        now={props.now}
                        onOpen={props.onOpen}
                      />
                    )}
                  </For>
                </div>
              </Show>
            </Show>
            <Show when={ready()?.truncated}>
              <p class="webui-lib-truncated">{text("artifacts.truncated")}</p>
            </Show>
          </div>
        </Match>
      </Switch>
    </LibraryPageShell>
  );
}
