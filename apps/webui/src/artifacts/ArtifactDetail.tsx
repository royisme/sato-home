// One artifact on the page (k-artifacts-2): its head with Open room and Download, the thing itself, and where it
// came from, folded into "Details" on a narrow page.
//
// Callers: `ArtifactsPage.tsx`. A test renders it per state.
import type { JSX } from "@solidjs/web";
import { createSignal, For, Show } from "solid-js";
import { LibraryError, LibraryLoading, LibraryPageShell } from "../LibraryParts";
import { type Locale, ourText, type TextKey } from "../text";
import { Button, ChevronDown } from "../ui";
import { ArtifactContent } from "./ArtifactContent";
import { ArtifactName } from "./ArtifactParts";
import type { Artifact } from "./artifactsApi";
import type { Content } from "./content";
import type { ListLoad } from "./listRead";
import { ageOf, dayOf, foldersShown, kindWord, placeOf, sizeOf } from "./model";

/** A path that may break after each `/`. */
const breakable = (path: string): JSX.Element => (
  <For each={path.split("/")}>
    {(step, index) => (
      <>
        {index() > 0 ? "/" : null}
        {index() > 0 ? <wbr /> : null}
        {step}
      </>
    )}
  </For>
);

function Origin(props: { item: Artifact; locale: Locale }) {
  const [open, setOpen] = createSignal(false);
  const text = (key: TextKey) => ourText(props.locale, key);
  const file = () => (props.item.kind === "file" ? props.item : undefined);
  return (
    <aside class="artifacts-origin" aria-label={text("artifacts.details")} data-open={open() ? "" : undefined}>
      <Button
        variant="ghost"
        size="sm"
        class="artifacts-more"
        aria-expanded={open()}
        onClick={() => setOpen((now) => !now)}
      >
        {text("artifacts.details")}
        <ChevronDown class="ha-disclosure" aria-hidden="true" />
      </Button>
      <dl class="artifacts-facts">
        <Show when={file()?.task}>
          {(task) => (
            <div>
              <dt>{text("artifacts.madeFor")}</dt>
              <dd dir="auto">{task().objective}</dd>
            </div>
          )}
        </Show>
        <div>
          <dt>{text("artifacts.lastNamed")}</dt>
          <dd>{dayOf(props.item.at, props.locale)}</dd>
        </div>
        <Show when={file()}>
          {(found) => (
            <>
              <div>
                <dt>{text("artifacts.changed")}</dt>
                <dd>{dayOf(found().modifiedAt, props.locale)}</dd>
              </div>
              <div>
                <dt>{text("artifacts.file")}</dt>
                <dd data-path>{breakable(found().path)}</dd>
              </div>
            </>
          )}
        </Show>
      </dl>
    </aside>
  );
}

/** The name an address still tells when its item is not listed: a file's own, else the page's. */
const lostName = (id: string, locale: Locale): string =>
  id.startsWith("f:") ? (id.split("/").at(-1) ?? id).replace(/^f:/, "") : ourText(locale, "artifacts.title");

export function ArtifactDetail(props: {
  locale: Locale;
  id: string;
  load: ListLoad;
  item: Artifact | undefined;
  content: Content;
  now: number;
  /** True when the item's conversation is one of the page's listed threads. */
  hasRoom: boolean;
  fileUrl: (path: string) => string;
  onBack: () => void;
  onOpenRoom: () => void;
  onRetryList: () => void;
  onRetryContent: () => void;
  onRefuse: () => void;
}) {
  const text = (key: TextKey) => ourText(props.locale, key);
  const failed = () => (props.load.kind === "failed" ? props.load.reason : undefined);
  const folder = () => {
    if (props.load.kind !== "ready") return "";
    return foldersShown(props.load.list.items).get(props.id) ?? "";
  };
  const gone = () => props.content.kind === "gone";
  const line = (item: Artifact) =>
    [kindWord(item, props.locale), sizeOf(item), placeOf(item, props.locale), ageOf(item.at, props.now, props.locale)]
      .filter(Boolean)
      .join(" · ");
  const lost = () => (
    <ArtifactContent
      item={{ id: props.id, kind: "html", title: "", at: 0, conv: null, space: null }}
      content={{ kind: "gone" }}
      locale={props.locale}
      fileUrl={props.fileUrl}
      onBack={props.onBack}
      onRetry={props.onRetryContent}
      onRefuse={props.onRefuse}
    />
  );
  return (
    <LibraryPageShell
      class="artifacts-page"
      columnClass="artifacts-open"
      back={{ label: text("artifacts.title"), onClick: props.onBack }}
    >
      <Show
        when={props.item}
        fallback={
          <Show
            when={props.load.kind === "ready"}
            fallback={
              <div class="artifacts-view">
                <Show when={failed()} fallback={<LibraryLoading locale={props.locale} />}>
                  {(reason) => <LibraryError locale={props.locale} reason={reason()} onRetry={props.onRetryList} />}
                </Show>
              </div>
            }
          >
            <div class="artifacts-head">
              <div class="artifacts-head-text">
                <h1 class="webui-lib-title" dir="auto">
                  {lostName(props.id, props.locale)}
                </h1>
              </div>
            </div>
            <div class="artifacts-view">{lost()}</div>
          </Show>
        }
      >
        {(item) => {
          const file = () => {
            const now = item();
            return now.kind === "file" ? now : undefined;
          };
          return (
            <>
              <div class="artifacts-head">
                <div class="artifacts-head-text">
                  <h1 class="webui-lib-title" dir="auto">
                    <ArtifactName folder={folder()} title={item().title} />
                  </h1>
                  <Show when={!gone()}>
                    <p class="webui-lib-desc">{line(item())}</p>
                  </Show>
                </div>
                <Show when={!gone() && (props.hasRoom || file() !== undefined)}>
                  <div class="artifacts-actions">
                    <Show when={props.hasRoom}>
                      <Button variant="outline" onClick={() => props.onOpenRoom()}>
                        {text("artifacts.openRoom")}
                      </Button>
                    </Show>
                    <Show when={file()}>
                      {(found) => (
                        <a
                          class="ui-button ui-button-variant-outline ui-button-size-md"
                          href={props.fileUrl(found().path)}
                          download={found().title}
                        >
                          {text("artifacts.download")}
                        </a>
                      )}
                    </Show>
                  </div>
                </Show>
              </div>
              <div class="artifacts-view">
                <ArtifactContent
                  item={item()}
                  content={props.content}
                  locale={props.locale}
                  fileUrl={props.fileUrl}
                  onBack={props.onBack}
                  onRetry={props.onRetryContent}
                  onRefuse={props.onRefuse}
                  explain
                  onOpenRoom={props.hasRoom ? props.onOpenRoom : undefined}
                />
              </div>
              <Show when={!gone()}>
                <Origin item={item()} locale={props.locale} />
              </Show>
            </>
          );
        }}
      </Show>
    </LibraryPageShell>
  );
}
