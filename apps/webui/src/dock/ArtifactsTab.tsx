// The dock's Artifacts tab (k-webui-artifact-1): every widget and chart of the open room, newest first, with a
// switcher strip when there is more than one, and the selected one shown full width (`WidgetCard` or `ChartCard`,
// with no Expand button: it is already expanded). A widget's prompt goes the room's composer path, as inline.
//
// Callers: `ArtifactDock.tsx`. A test renders it on the server, empty and populated.
import { For, Match, Show, Switch } from "solid-js";
import type { ChatLine } from "../api";
import type { ChatWidget } from "../api-validate";
import { ChartCard } from "../genui/ChartCard";
import { WidgetCard } from "../genui/WidgetCard";
import { type Locale, ourText } from "../text";

/** One artifact of the room: the seq of its line and its widget. */
export type ArtifactItem = { seq: number; widget: ChatWidget };

/** The room's widget lines that carry a widget, newest first. */
export function artifactsOf(lines: readonly ChatLine[]): ArtifactItem[] {
  const items: ArtifactItem[] = [];
  for (const line of lines) {
    if (line.kind === "widget" && line.widget !== undefined) items.push({ seq: line.seq, widget: line.widget });
  }
  return items.sort((a, b) => b.seq - a.seq);
}

const chartOf = (widget: ChatWidget) => (widget.kind === "chart" ? widget : undefined);
const htmlOf = (widget: ChatWidget) => (widget.kind === "html" ? widget : undefined);

/** The artifact to show: the selected seq when the room holds it, else the newest. */
export const selectedArtifact = (items: readonly ArtifactItem[], seq: number | null): ArtifactItem | undefined =>
  items.find((item) => item.seq === seq) ?? items[0];

export function ArtifactsTab(props: {
  lines: readonly ChatLine[];
  locale: Locale;
  selectedSeq: number | null;
  onSelect: (seq: number) => void;
  onSendPrompt?: (text: string) => void;
}) {
  const items = () => artifactsOf(props.lines);
  const shown = () => selectedArtifact(items(), props.selectedSeq);
  return (
    <div class="dock-artifacts">
      <Show when={items().length > 1}>
        <div class="dock-switcher" role="listbox" aria-label={ourText(props.locale, "dock.artifacts.list")}>
          <For each={items()} keyed={(item) => item.seq}>
            {(item) => (
              <button
                type="button"
                class="dock-switch"
                role="option"
                aria-selected={shown()?.seq === item().seq ? "true" : "false"}
                data-kind={item().widget.kind}
                onClick={() => props.onSelect(item().seq)}
              >
                {item().widget.title}
              </button>
            )}
          </For>
        </div>
      </Show>
      <Show when={shown()} fallback={<p class="dock-note">{ourText(props.locale, "dock.artifacts.empty")}</p>}>
        {(item) => (
          <div class="dock-artifact">
            <Switch>
              <Match when={chartOf(item().widget)}>
                {(chart) => <ChartCard widget={chart()} locale={props.locale} />}
              </Match>
              <Match when={htmlOf(item().widget)}>
                {(html) => <WidgetCard widget={html()} locale={props.locale} onSendPrompt={props.onSendPrompt} />}
              </Match>
            </Switch>
          </div>
        )}
      </Show>
    </div>
  );
}
