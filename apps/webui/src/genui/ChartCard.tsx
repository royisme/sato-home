// An inline chart (k-webui-genui-1): a `render_chart` widget drawn as native SVG with no library: bars, a
// donut or a line in the page's chart colours, its title and description, a legend table of the values, and one
// point highlighted on hover or focus (the legend row and the mark share it). No points, or a pie whose values
// sum to zero, shows a short empty note instead of a drawing.
//
// Callers: `GenUiLine.tsx`. A test renders it on the server.
import { createSignal, For, Match, Show, Switch } from "solid-js";
import type { ChartPoint, ChatWidget } from "../api-validate";
import { type Locale, ourText } from "../text";
import { barLayout, colorAt, linePoints, pieSlices, VIEW_H, VIEW_W, valueText } from "./chartGeometry";

export type ChartWidget = Extract<ChatWidget, { kind: "chart" }>;

/** The words a screen reader reads for the chart: its title and every point. */
export const chartLabel = (widget: ChartWidget): string =>
  `${widget.title}: ${widget.data.map((point) => `${point.label} ${valueText(point.value)}`).join(", ")}`;

/** Whether the chart has nothing to draw: no points, or a pie with no positive value. */
export const chartEmpty = (widget: ChartWidget): boolean =>
  widget.data.length === 0 || (widget.chartType === "pie" && pieSlices(widget.data).length === 0);

export function ChartCard(props: { widget: ChartWidget; locale: Locale }) {
  const [active, setActive] = createSignal<number | null>(null);
  const dim = (index: number): boolean => active() !== null && active() !== index;
  const hover = (index: number) => ({
    onMouseEnter: () => setActive(index),
    onMouseLeave: () => setActive(null),
    onFocus: () => setActive(index),
    onBlur: () => setActive(null),
  });
  const data = (): readonly ChartPoint[] => props.widget.data;
  return (
    <figure class="genui-card genui-chart" data-chart={props.widget.chartType}>
      <figcaption class="genui-head">
        <span class="genui-title">{props.widget.title}</span>
        <Show when={props.widget.description}>{(text) => <span class="genui-description">{text()}</span>}</Show>
      </figcaption>
      <Show
        when={!chartEmpty(props.widget)}
        fallback={<p class="genui-empty">{ourText(props.locale, "widget.emptyChart")}</p>}
      >
        <svg
          class="genui-chart-svg"
          viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
          role="img"
          aria-label={chartLabel(props.widget)}
        >
          <title>{props.widget.title}</title>
          <Switch>
            <Match when={props.widget.chartType === "bar"}>
              <line
                class="genui-axis"
                x1="0"
                x2={VIEW_W}
                y1={barLayout(data()).baseline}
                y2={barLayout(data()).baseline}
              />
              <For each={barLayout(data()).bars}>
                {(bar, index) => (
                  <g class="genui-mark" data-dim={dim(index()) ? "true" : undefined} {...hover(index())}>
                    <rect x={bar.x} y={bar.y} width={bar.width} height={bar.height} rx="3" fill={colorAt(index())} />
                    <text class="genui-tick" x={bar.labelX} y={VIEW_H - 12} text-anchor="middle">
                      {data()[index()]?.label}
                    </text>
                  </g>
                )}
              </For>
            </Match>
            <Match when={props.widget.chartType === "pie"}>
              <For each={pieSlices(data())}>
                {(slice) => (
                  <path
                    class="genui-mark"
                    d={slice.path}
                    fill={colorAt(slice.index)}
                    fill-rule="evenodd"
                    data-dim={dim(slice.index) ? "true" : undefined}
                    {...hover(slice.index)}
                  />
                )}
              </For>
            </Match>
            <Match when={props.widget.chartType === "line"}>
              <line
                class="genui-axis"
                x1="0"
                x2={VIEW_W}
                y1={linePoints(data()).baseline}
                y2={linePoints(data()).baseline}
              />
              <polyline
                class="genui-series"
                fill="none"
                stroke={colorAt(0)}
                points={linePoints(data())
                  .points.map((point) => `${point.x},${point.y}`)
                  .join(" ")}
              />
              <For each={linePoints(data()).points}>
                {(point, index) => (
                  <circle
                    class="genui-mark"
                    cx={point.x}
                    cy={point.y}
                    r={active() === index() ? 6 : 4}
                    fill={colorAt(0)}
                    data-dim={dim(index()) ? "true" : undefined}
                    {...hover(index())}
                  />
                )}
              </For>
            </Match>
          </Switch>
        </svg>
      </Show>
      <Show when={data().length > 0}>
        <table class="genui-legend">
          <tbody>
            <For each={data()}>
              {(point, index) => (
                <tr tabindex="0" data-active={active() === index() ? "true" : undefined} {...hover(index())}>
                  <th scope="row">
                    <span
                      class="genui-swatch"
                      style={{ background: colorAt(props.widget.chartType === "line" ? 0 : index()) }}
                    />
                    {point.label}
                  </th>
                  <td>{valueText(point.value)}</td>
                </tr>
              )}
            </For>
          </tbody>
        </table>
      </Show>
    </figure>
  );
}
