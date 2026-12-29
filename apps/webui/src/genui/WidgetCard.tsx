// An inline HTML widget (k-webui-genui-1): a `render_widget` fragment shown in a frame sandboxed to scripts
// alone, with a strict CSP from `assembleDocument.ts`, no referrer, and no other sandbox token, so it has an
// opaque origin and cannot navigate the page or open windows. The header holds the title, the description, a
// Preview | Source toggle (Source shows the fragment as escaped text) and an Expand button when `onExpand` is
// given (the Artifact Dock's hook). A diagonal shimmer covers the frame until its first height report. A message
// counts only when it comes from this frame's own window: a height is clamped to 80..1200 px, and a prompt goes
// to `onSendPrompt`, which sends it through the room's composer path and never answers an approval (K9).
//
// Callers: `GenUiLine.tsx` and `artifacts/ArtifactContent.tsx`. A test renders it on the server and fences its frame's attributes.
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, onCleanup, onSettled, Show } from "solid-js";
import type { ChatWidget } from "../api-validate";
import { type Locale, ourText } from "../text";
import { assembleWidgetDocument } from "./assembleDocument";

export type HtmlWidget = Extract<ChatWidget, { kind: "html" }>;

/** The frame's height bounds, in px, and its height before the first report. */
export const MIN_HEIGHT = 80;
export const MAX_HEIGHT = 1200;
const FIRST_HEIGHT = 160;
/** A frame that never reports drops its shimmer after this long. */
const SETTLE_MS = 2_500;
/** The longest prompt a widget may send, as the page's send route takes it. */
const PROMPT_CHARS = 4_000;

export const clampHeight = (height: number): number => Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, Math.ceil(height)));

/** Whether the page shows its dark theme now (`ui/color-scheme.ts` writes the attribute). */
const pageDark = (): boolean =>
  typeof document !== "undefined" && document.documentElement.dataset.colorScheme === "dark";

export function WidgetCard(props: {
  widget: HtmlWidget;
  locale: Locale;
  onSendPrompt?: (text: string) => void;
  onExpand?: (widget: HtmlWidget) => void;
  /** A line under the frame (k-artifacts-2). */
  footer?: JSX.Element;
}) {
  const [mode, setMode] = createSignal<"preview" | "source">("preview");
  const [loading, setLoading] = createSignal(true);
  const [height, setHeight] = createSignal(FIRST_HEIGHT);
  const [refused, setRefused] = createSignal(false);
  // The theme the document starts with; later changes reach the frame as a message, so it never reloads.
  const startDark = pageDark();
  const doc = createMemo(() => assembleWidgetDocument(props.widget.html, startDark));
  let frame: HTMLIFrameElement | undefined;

  const postTheme = (): void => {
    frame?.contentWindow?.postMessage({ type: "widget-theme", dark: pageDark() }, "*");
  };

  const onMessage = (event: MessageEvent): void => {
    if (frame === undefined || frame.contentWindow === null || event.source !== frame.contentWindow) return;
    const data: unknown = event.data;
    if (typeof data !== "object" || data === null || !("type" in data)) return;
    if (
      data.type === "widget-resize" &&
      "height" in data &&
      typeof data.height === "number" &&
      Number.isFinite(data.height)
    ) {
      setHeight(clampHeight(data.height));
      setLoading(false);
      return;
    }
    if (data.type === "send-prompt" && "text" in data && typeof data.text === "string") {
      const text = data.text.trim().slice(0, PROMPT_CHARS);
      if (text === "" || props.onSendPrompt === undefined) {
        setRefused(true);
        return;
      }
      setRefused(false);
      props.onSendPrompt(text);
    }
  };

  onSettled(() => {
    window.addEventListener("message", onMessage);
    const scheme = new MutationObserver(postTheme);
    scheme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-color-scheme"] });
    const settle = window.setTimeout(() => setLoading(false), SETTLE_MS);
    return () => {
      window.removeEventListener("message", onMessage);
      scheme.disconnect();
      window.clearTimeout(settle);
    };
  });
  onCleanup(() => {
    frame = undefined;
  });

  return (
    <section class="genui-card genui-widget" aria-label={props.widget.title}>
      <header class="genui-head genui-head-row">
        <div class="genui-head-text">
          <span class="genui-title">{props.widget.title}</span>
          <Show when={props.widget.description}>{(text) => <span class="genui-description">{text()}</span>}</Show>
        </div>
        <div class="genui-tools">
          <fieldset class="genui-toggle">
            <button
              type="button"
              class="genui-tab"
              aria-pressed={mode() === "preview" ? "true" : "false"}
              onClick={() => setMode("preview")}
            >
              {ourText(props.locale, "widget.preview")}
            </button>
            <button
              type="button"
              class="genui-tab"
              aria-pressed={mode() === "source" ? "true" : "false"}
              onClick={() => setMode("source")}
            >
              {ourText(props.locale, "widget.source")}
            </button>
          </fieldset>
          <Show when={props.onExpand}>
            {(expand) => (
              <button type="button" class="genui-tab" onClick={() => expand()(props.widget)}>
                {ourText(props.locale, "widget.expand")}
              </button>
            )}
          </Show>
        </div>
      </header>
      <div class="genui-stage" hidden={mode() !== "preview"} data-loading={loading() ? "true" : undefined}>
        <iframe
          ref={frame}
          class="genui-frame"
          title={props.widget.title}
          sandbox="allow-scripts"
          referrerpolicy="no-referrer"
          srcdoc={doc()}
          style={{ height: `${height()}px` }}
          onLoad={postTheme}
        />
        <Show when={loading()}>
          <div class="genui-shimmer" role="status" aria-label={ourText(props.locale, "widget.loading")} />
        </Show>
      </div>
      <Show when={mode() === "source"}>
        <pre class="genui-source">
          <code>{props.widget.html}</code>
        </pre>
      </Show>
      <Show when={refused()}>
        <p class="genui-note" role="status">
          {ourText(props.locale, "genui.sendRefused")}
        </p>
      </Show>
      {props.footer}
    </section>
  );
}
