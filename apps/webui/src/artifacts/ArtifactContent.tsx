// The thing itself (k-artifacts-2), as the design shows each type: Markdown, a table, plain text, a sandboxed
// frame for HTML and SVG, a widget or chart, a picture, the browser's player, or a panel saying why not. HTML
// and SVG text reaches only the frame's `srcdoc`.
//
// Callers: `ArtifactDetail.tsx` (the page) and `DockArtifacts.tsx`. A test renders it per state.
import { createSignal, For, Match, Show, Switch } from "solid-js";
import { ChartCard } from "../genui/ChartCard";
import { WidgetCard } from "../genui/WidgetCard";
import { LibraryEmptyPanel, LibraryError, LibraryLoading, LibraryMarkdownCard } from "../LibraryParts";
import { type Locale, ourText } from "../text";
import { Button } from "../ui";
import type { Artifact, ArtifactText } from "./artifactsApi";
import type { Content } from "./content";
import { parseCsv, textShapeOf } from "./model";

export type ContentProps = {
  item: Artifact;
  content: Content;
  locale: Locale;
  fileUrl: (path: string) => string;
  onRetry: () => void;
  /** The browser could not show a picture or audio file. */
  onRefuse: () => void;
  /** The gone panel's way back; none in the dock, which has its own. */
  onBack?: () => void;
  /** A widget's prompt: sent by the caller, or, with `explain`, answered by a line saying where it is sent. */
  onSendPrompt?: (text: string) => void;
  explain?: boolean;
  /** Opens the widget's own room; absent when it has none here. */
  onOpenRoom?: () => void;
};

function Frame(props: ContentProps & { title: string; html: string }) {
  const [asked, setAsked] = createSignal(false);
  const send = () => (props.explain === true ? () => setAsked(true) : props.onSendPrompt);
  return (
    <WidgetCard
      widget={{ kind: "html", title: props.title, html: props.html }}
      locale={props.locale}
      onSendPrompt={send()}
      footer={
        <Show when={asked()}>
          <div class="artifacts-refusal" role="status">
            <p class="genui-note">{ourText(props.locale, "artifacts.widgetElsewhere")}</p>
            <Show when={props.onOpenRoom}>
              {(open) => (
                <Button variant="outline" size="sm" onClick={() => open()()}>
                  {ourText(props.locale, "artifacts.openRoom")}
                </Button>
              )}
            </Show>
          </div>
        </Show>
      }
    />
  );
}

function Table(props: { source: string }) {
  const rows = () => parseCsv(props.source);
  return (
    <div class="webui-lib-card">
      <div class="webui-lib-doc message-copy message-markdown">
        <div class="message-markdown-table-scroll">
          <table>
            <thead>
              <tr>
                <For each={rows()[0] ?? []}>{(cell) => <th>{cell}</th>}</For>
              </tr>
            </thead>
            <tbody>
              <For each={rows().slice(1)}>
                {(row) => (
                  <tr>
                    <For each={row}>{(cell) => <td>{cell}</td>}</For>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

function TextBody(props: ContentProps & { text: ArtifactText }) {
  const shape = () => textShapeOf(props.item.title);
  return (
    <Show
      when={shape() !== "markdown"}
      fallback={
        <LibraryMarkdownCard locale={props.locale} body={props.text.content} truncated={props.text.truncated} />
      }
    >
      <Switch>
        <Match when={shape() === "table"}>
          <Table source={props.text.content} />
        </Match>
        <Match when={shape() === "frame"}>
          <Frame {...props} title={props.item.title} html={props.text.content} />
        </Match>
        <Match when={shape() === "plain"}>
          <div class="webui-lib-card">
            <pre class="webui-lib-doc artifacts-text">{props.text.content}</pre>
          </div>
        </Match>
      </Switch>
      <Show when={props.text.truncated}>
        <p class="webui-lib-truncated">{ourText(props.locale, "library.truncated")}</p>
      </Show>
    </Show>
  );
}

type Part<K extends Content["kind"]> = Extract<Content, { kind: K }>;

const isPart = <K extends Content["kind"]>(content: Content, kind: K): content is Part<K> => content.kind === kind;

const part = <K extends Content["kind"]>(content: Content, kind: K): Part<K> | undefined =>
  isPart(content, kind) ? content : undefined;

export function ArtifactContent(props: ContentProps) {
  const text = (key: Parameters<typeof ourText>[1]) => ourText(props.locale, key);
  return (
    <Switch>
      <Match when={props.content.kind === "loading"}>
        <LibraryLoading locale={props.locale} />
      </Match>
      <Match when={part(props.content, "failed")}>
        {(failed) => <LibraryError locale={props.locale} reason={failed().reason} onRetry={props.onRetry} />}
      </Match>
      <Match when={props.content.kind === "gone"}>
        <LibraryEmptyPanel
          title={text("artifacts.goneTitle")}
          body={text("artifacts.goneBody")}
          action={props.onBack && { label: text("artifacts.back"), onClick: props.onBack }}
        />
      </Match>
      <Match when={props.content.kind === "refused"}>
        <LibraryEmptyPanel title={text("artifacts.refusedTitle")} body={text("artifacts.refusedBody")} />
      </Match>
      <Match when={part(props.content, "widget")}>
        {(found) => {
          const chart = () => {
            const { widget } = found();
            return widget.kind === "chart" ? widget : undefined;
          };
          const html = () => {
            const { widget } = found();
            return widget.kind === "html" ? widget : undefined;
          };
          return (
            <>
              <Show when={chart()}>{(widget) => <ChartCard widget={widget()} locale={props.locale} />}</Show>
              <Show when={html()}>{(widget) => <Frame {...props} title={widget().title} html={widget().html} />}</Show>
            </>
          );
        }}
      </Match>
      <Match when={part(props.content, "text")}>{(found) => <TextBody {...props} text={found().text} />}</Match>
      <Match when={part(props.content, "media")}>
        {(found) => (
          <Show when={props.item.kind === "file" ? props.item : undefined}>
            {(file) => (
              <Show
                when={found().media === "picture"}
                fallback={
                  <div class="artifacts-player">
                    <audio
                      controls
                      preload="metadata"
                      src={props.fileUrl(file().path)}
                      aria-label={file().title}
                      onError={() => props.onRefuse()}
                    >
                      <track kind="captions" />
                    </audio>
                  </div>
                }
              >
                <div class="artifacts-picture">
                  <img src={props.fileUrl(file().path)} alt={file().title} onError={() => props.onRefuse()} />
                </div>
              </Show>
            )}
          </Show>
        )}
      </Match>
    </Switch>
  );
}
