// One widget line of a room's timeline (k-webui-genui-1): a chart as `ChartCard`, an HTML fragment as
// `WidgetCard`, both in the centred 734 px column. With `onExpand` (k-webui-artifact-1) the widget's own Expand
// button, or for a chart an Expand button under it, opens the room's Artifact Dock on this line.
//
// Callers: `Timeline.tsx`, for a `widget` line that carries its widget.
import { Match, Show, Switch } from "solid-js";
import type { ChatWidget } from "../api-validate";
import { type Locale, ourText } from "../text";
import { ChartCard } from "./ChartCard";
import { WidgetCard } from "./WidgetCard";

export function GenUiLine(props: {
  widget: ChatWidget;
  locale: Locale;
  onSendPrompt?: (text: string) => void;
  onExpand?: () => void;
}) {
  return (
    <div class="genui-line">
      <Switch>
        <Match when={props.widget.kind === "chart" ? props.widget : undefined}>
          {(chart) => (
            <>
              <ChartCard widget={chart()} locale={props.locale} />
              <Show when={props.onExpand}>
                {(expand) => (
                  <div class="genui-line-tools">
                    <button type="button" class="genui-tab" onClick={() => expand()()}>
                      {ourText(props.locale, "widget.expand")}
                    </button>
                  </div>
                )}
              </Show>
            </>
          )}
        </Match>
        <Match when={props.widget.kind === "html" ? props.widget : undefined}>
          {(html) => (
            <WidgetCard
              widget={html()}
              locale={props.locale}
              onSendPrompt={props.onSendPrompt}
              onExpand={props.onExpand === undefined ? undefined : () => props.onExpand?.()}
            />
          )}
        </Match>
      </Switch>
    </div>
  );
}
