// Purpose: the inline GenUI cards (k-webui-genui-1) render on the server: a chart for bar, pie and line with its
// legend and accessible label, an empty note for no points and a zero-sum pie, and a widget with its header, toggle,
// optional Expand and a frame sandboxed to scripts alone; `isChatWidget` accepts both shapes and refuses bad ones.
import { renderToString } from "@solidjs/web";
import { createComponent } from "solid-js";
import { describe, expect, it } from "vitest";
import { type ChatWidget, isChatWidget, isLine } from "../src/api-validate";
import { ChartCard, type ChartWidget } from "../src/genui/ChartCard";
import { clampHeight, type HtmlWidget, WidgetCard } from "../src/genui/WidgetCard";

const chart = (chartType: ChartWidget["chartType"], data: ChartWidget["data"]): ChartWidget => ({
  kind: "chart",
  chartType,
  title: "Week",
  description: "Steps",
  data,
});
const POINTS = [
  { label: "Mon", value: 3 },
  { label: "Tue", value: 1.5 },
];
const renderChart = (widget: ChartWidget): string =>
  renderToString(() => createComponent(ChartCard, { widget, locale: "en" }));
const HTML: HtmlWidget = { kind: "html", title: "Form", html: "<b>bold</b><input type=password>" };

describe("ChartCard", () => {
  it.each(["bar", "pie", "line"] as const)("draws a %s chart with its legend and label", (type) => {
    const html = renderChart(chart(type, POINTS));
    expect(html).toContain('role="img"');
    expect(html).toContain('aria-label="Week: Mon 3, Tue 1.5"');
    expect(html).toContain(`data-chart="${type}"`);
    expect(html).toContain("Steps");
    expect(html).toContain("genui-legend");
    expect(html).toContain(type === "bar" ? "<rect" : type === "pie" ? "<path" : "<polyline");
  });

  it("shows the empty note for no points and for a pie that sums to zero", () => {
    expect(renderChart(chart("bar", []))).toContain("No data to chart");
    const zero = renderChart(
      chart("pie", [
        { label: "a", value: 0 },
        { label: "b", value: 0 },
      ]),
    );
    expect(zero).toContain("No data to chart");
    expect(zero).not.toContain("<path");
  });

  it("draws a single-slice pie as a whole ring", () => {
    const html = renderChart(chart("pie", [{ label: "all", value: 5 }]));
    expect(html.match(/ Z/g)?.length).toBe(2);
  });
});

describe("WidgetCard", () => {
  it("renders the header, the toggle and a frame sandboxed to scripts alone", () => {
    const html = renderToString(() => createComponent(WidgetCard, { widget: HTML, locale: "en" }));
    expect(html).toContain("Form");
    expect(html).toContain("Preview");
    expect(html).toContain("Source");
    expect(html).not.toContain("Expand");
    expect(html).toContain('sandbox="allow-scripts"');
    expect(html).toContain('referrerpolicy="no-referrer"');
    expect(html).not.toMatch(/allow-same-origin|allow-top-navigation|allow-popups/);
    expect(html).toContain("srcdoc=");
    expect(html).toContain("genui-shimmer");
  });

  it("shows Expand only when onExpand is given", () => {
    const html = renderToString(() =>
      createComponent(WidgetCard, { widget: HTML, locale: "zh", onExpand: () => undefined }),
    );
    expect(html).toContain("展开");
  });

  it("clamps a reported height to 80..1200 px", () => {
    expect(clampHeight(10)).toBe(80);
    expect(clampHeight(300.2)).toBe(301);
    expect(clampHeight(99_999)).toBe(1200);
  });
});

describe("isChatWidget", () => {
  it("accepts an html widget and a chart", () => {
    expect(isChatWidget(HTML)).toBe(true);
    expect(isChatWidget(chart("line", POINTS))).toBe(true);
  });

  it.each([
    { kind: "html", title: "t" },
    { kind: "chart", chartType: "radar", title: "t", data: [] },
    { kind: "chart", chartType: "bar", title: "t", data: [{ label: "a", value: "1" }] },
    { kind: "video", title: "t" },
    null,
  ])("refuses %j", (value) => {
    expect(isChatWidget(value)).toBe(false);
  });

  it("lets a widget line through isLine and refuses one with a bad widget", () => {
    const widget: ChatWidget = chart("bar", POINTS);
    const line = { seq: 1, at: 1, kind: "widget", text: "[chart] Week", missing: 0, widget };
    expect(isLine(line)).toBe(true);
    expect(isLine({ ...line, widget: { kind: "html" } })).toBe(false);
  });
});
