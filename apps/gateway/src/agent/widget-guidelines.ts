// `widget_guidelines` (k-almatools-1): the facts of the page's widget frame that `render_widget` draws into
// (`apps/webui/src/genui/assembleDocument.ts`): its theme variables, its sandbox and CSP, and layout notes for
// four kinds of widget. A deferred read-only tool, so the text costs nothing until a turn loads it with
// `tool_search`. It returns fixed facts and contracts of the frame; what a widget shows stays the agent's (K1).
//
// Caller: `wiring/tasks.ts` installs it in `homeagent-tools` beside `render_widget` and `render_chart`.

import { defineTool } from "@earendil-works/pi-durable";
import { arr, obj, oneOf, opt } from "@earendil-works/pi-schema";

export const WIDGET_GUIDELINES_TOOL = "widget_guidelines";
export const WIDGET_MODULES = ["chart", "diagram", "interactive", "mockup"] as const;
export type WidgetModule = (typeof WIDGET_MODULES)[number];

/** The frame's contract, returned on every call. */
export const WIDGET_CORE = `Widget frame (render_widget):
- The fragment runs in an iframe sandboxed to allow-scripts with a strict CSP: no network, no external CDN, fonts, images or scripts, no cookies, no localStorage, no navigation. Use inline HTML, inline SVG, inline CSS and inline JS only.
- Theme variables follow the page's light or dark theme; use them instead of fixed colours: var(--background), var(--foreground), var(--primary), var(--primary-foreground), var(--muted), var(--muted-foreground), var(--border), var(--radius), var(--chart-1) to var(--chart-5). A fixed colour can vanish in one of the two themes.
- The frame's background is transparent so the widget sits in the chat flow; it reports its own height, so size by content, not by a fixed viewport height.
- Layout: a 4px spacing grid, 1px solid var(--border) for lines and card edges, corner radius var(--radius), at most 3 levels of text hierarchy.
- window.sendPrompt(text) sends text as the owner's next message; call it only after the owner acts (a click or a submit). Password fields are redacted from it.
- Motion goes inside @media (prefers-reduced-motion: no-preference). Do not put 3D CSS transforms on SVG nodes that connectors attach to.
- Only the page shows a widget; Telegram and voice do not.`;

/** One block per module, returned when asked. */
export const WIDGET_MODULE_TEXT: Record<WidgetModule, string> = {
  chart: `Charts:
- render_chart draws a native bar, pie or line chart of up to 50 labelled points; it fits a standard chart of that size.
- A scatter plot, heatmap, sparkline, dual-axis or annotated chart is inline SVG in render_widget.
- Colour series with var(--chart-1) to var(--chart-5), axes and grid with var(--border) and var(--muted-foreground); use font-variant-numeric: tabular-nums for numbers.`,
  diagram: `Diagrams:
- One inline <svg> with a viewBox and width 100%, so it scales to the chat column.
- Keep it small: at most 2 colour ramps, at most 4 boxes per horizontal row, short subtitles.
- Orthogonal connectors; define arrow markers once in <defs> and stroke them with var(--muted-foreground) or var(--border).`,
  interactive: `Interactive widgets:
- One horizontal control bar above the output; results update live as a slider or input changes.
- Step and reset controls where the widget has state.
- Every control has a label (a <label> or aria-label) and a visible :focus-visible state, and works by keyboard.`,
  mockup: `Mockups:
- Cards, forms and metric grids in plain CSS; a metric grid fits the column with grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)).
- Text on var(--background) uses var(--foreground), secondary text var(--muted-foreground), a primary button var(--primary) with var(--primary-foreground).
- Width follows the chat column: no fixed widths wider than it.`,
};

const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });

export function createWidgetGuidelinesTool() {
  return defineTool({
    name: WIDGET_GUIDELINES_TOOL,
    description:
      "Return the facts of the page's widget frame that render_widget draws into: its theme variables, sandbox and CSP, sendPrompt, and layout notes. modules adds notes for chart, diagram, interactive or mockup widgets. Returns text.",
    parameters: obj({
      modules: opt(arr(oneOf(WIDGET_MODULES), { minItems: 1, maxItems: 4 })),
    }),
    replay: "safe",
    deferred: true,
    execute: async (args) => {
      const asked = [...new Set(args.modules ?? [])].filter((name): name is WidgetModule => (WIDGET_MODULES as readonly string[]).includes(name));
      return text([WIDGET_CORE, ...asked.map((name) => WIDGET_MODULE_TEXT[name])].join("\n\n"));
    },
  });
}
