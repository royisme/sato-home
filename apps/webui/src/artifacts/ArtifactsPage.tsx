// The Artifacts page (k-artifacts-2), `#/artifacts` and `#/artifacts/<id>`: what the agent made or handed over in
// every room. No route returns one item, so both addresses read the list and the detail takes its item by id.
//
// Callers: `App.tsx`.
import { createSignal, Show } from "solid-js";
import type { ChatApiDeps } from "../api";
import { pageStorage } from "../pins";
import { openLibraryHash, openRoomHash } from "../route";
import type { Locale } from "../text";
import { ArtifactDetail } from "./ArtifactDetail";
import { ArtifactsList, type ListLayout } from "./ArtifactsList";
import { createContent } from "./content";
import { createList } from "./listRead";
import { type Filters, NO_FILTERS, roomConvOf } from "./model";

/** Where the List or Grid choice is kept. */
export const LAYOUT_KEY = "homeagent.webui.artifacts.view";

export const savedLayout = (storage: Pick<Storage, "getItem"> | undefined): ListLayout =>
  storage?.getItem(LAYOUT_KEY) === "grid" ? "grid" : "list";

export function ArtifactsPage(props: {
  deps: ChatApiDeps;
  fileUrl: (path: string) => string;
  threads: readonly { conv: string }[];
  locale: Locale;
  id: string | null;
}) {
  const list = createList(
    props.deps,
    () => (props.id === null ? "list" : "one"),
    () => undefined,
  );
  const [filters, setFilters] = createSignal<Filters>(NO_FILTERS);
  const [layout, setLayout] = createSignal(savedLayout(pageStorage()));
  const keepLayout = (next: ListLayout) => {
    setLayout(next);
    try {
      pageStorage()?.setItem(LAYOUT_KEY, next);
    } catch {
      // A full or refused storage keeps the choice for this page only.
    }
  };
  const item = () => {
    const load = list.load();
    return load.kind === "ready" ? load.list.items.find((each) => each.id === props.id) : undefined;
  };
  const opened = createContent(props.deps, item);
  const room = () => roomConvOf(item(), props.threads);
  return (
    <Show
      when={props.id}
      fallback={
        <ArtifactsList
          locale={props.locale}
          load={list.load()}
          filters={filters()}
          layout={layout()}
          now={Date.now()}
          fileUrl={props.fileUrl}
          onFilters={setFilters}
          onLayout={keepLayout}
          onOpen={(id) => openLibraryHash("artifacts", id)}
          onRetry={list.retry}
        />
      }
    >
      {(id) => (
        <ArtifactDetail
          locale={props.locale}
          id={id()}
          load={list.load()}
          item={item()}
          content={opened.content()}
          now={Date.now()}
          hasRoom={room() !== undefined}
          fileUrl={props.fileUrl}
          onBack={() => openLibraryHash("artifacts")}
          onOpenRoom={() => {
            const conv = room();
            if (conv !== undefined) openRoomHash(conv);
          }}
          onRetryList={list.retry}
          onRetryContent={opened.retry}
          onRefuse={opened.refuse}
        />
      )}
    </Show>
  );
}
