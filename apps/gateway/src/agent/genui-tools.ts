// Inline GenUI (k-webui-genui-1): two deferred controller tools that put a widget into the calling
// conversation's journal as one `widget` row. `render_widget` carries a self-contained HTML/SVG/CSS/JS
// fragment that only the page renders, in an iframe sandboxed to `allow-scripts` with a strict CSP;
// `render_chart` carries a structured bar, pie or line chart the page draws as native SVG. The host never
// runs the HTML, asks no approval and sends nothing outside: the row is written and the page reads it
// through `/api/conversations/lines` and `/api/conversations/stream`. Every string is scrubbed of
// secrets before it is written (K12). A `widget` row is a page line only: it is not in `HISTORY_KINDS`,
// so its HTML never reaches a model prompt.
//
// Caller: `wiring/tasks.ts` installs both in the `homeagent-tools` extension. A test passes a temp
// database, a fixed conversation, its own secret values and a fixed clock.

import { defineTool, type ConversationId } from "@earendil-works/pi-durable";
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { arr, num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { append, type ChartPoint, type ChatWidget, type Conv } from "../coordinator/journal";
import { scrubSecrets } from "./memory";

export const RENDER_WIDGET_TOOL = "render_widget";
export const RENDER_CHART_TOOL = "render_chart";
/** The longest HTML fragment one widget carries, in characters. */
export const GENUI_HTML_CAP = 64_000;
/** The most points one chart carries. */
export const GENUI_CHART_MAX_POINTS = 50;

const TITLE_CHARS = 120;
const DESCRIPTION_CHARS = 400;
const LABEL_CHARS = 80;
const CHART_TYPES = ["bar", "pie", "line"] as const;

export type GenUiDeps = {
  database: SqliteDatabase;
  /** The conversation of a call (`coordinator/threads.ts` `convOf`). */
  convOf: (conversationId: ConversationId) => Conv | undefined;
  /** The secret values to scrub, read at call time (`envSecretValues`). */
  envValues: () => readonly string[];
  now: () => number;
};

const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });

/** The refusal of a bad title or description, or undefined when both fit. */
const headerRefusal = (title: string, description: string | undefined): string | undefined => {
  if (title.trim() === "") return "refused: title is empty.";
  if (title.length > TITLE_CHARS) return `refused: title is longer than ${TITLE_CHARS} characters.`;
  if (description !== undefined && description.length > DESCRIPTION_CHARS) return `refused: description is longer than ${DESCRIPTION_CHARS} characters.`;
  return undefined;
};

/** Writes one `widget` row into the calling conversation and returns its seq. */
async function writeWidget(deps: GenUiDeps, conversationId: ConversationId, label: string, widget: ChatWidget): Promise<number> {
  const conv: Conv = deps.convOf(conversationId) ?? "page";
  const at = deps.now();
  return deps.database.transaction((tx) => append(tx, { at, kind: "widget", conv, payload: { text: `${label} ${widget.title}`, widget } }));
}

export function createGenUiTools(deps: GenUiDeps) {
  const scrub = (value: string): string => scrubSecrets(value, deps.envValues());

  const widget = defineTool({
    name: RENDER_WIDGET_TOOL,
    description:
      "Show the owner an interactive widget inline in this conversation on the page: a self-contained HTML fragment (HTML, inline SVG, inline CSS and inline JS) rendered in a sandboxed frame with no network, no cookies and no navigation. Theme variables such as var(--background), var(--foreground), var(--primary), var(--border) and var(--chart-1) to var(--chart-5) follow the page's light or dark theme. A script may call window.sendPrompt(text) to send text as the owner's next message, after the owner acts on it. Use it when a picture, form or small tool says more than words. widget_guidelines returns the frame's theme, layout and sandbox guidelines. Only the page shows it; Telegram and voice do not. Returns a receipt.",
    parameters: obj({
      title: str({ minLength: 1, maxLength: TITLE_CHARS }),
      description: opt(str({ maxLength: DESCRIPTION_CHARS })),
      html: str({ minLength: 1, maxLength: GENUI_HTML_CAP }),
    }),
    replay: "unsafe",
    deferred: true,
    execute: async (args, api) => {
      const refused = headerRefusal(args.title, args.description);
      if (refused !== undefined) return text(refused);
      if (args.html.trim() === "") return text("refused: html is empty.");
      if (args.html.length > GENUI_HTML_CAP) return text(`refused: html is longer than ${GENUI_HTML_CAP} characters.`);
      const title = scrub(args.title);
      const description = args.description === undefined || args.description === "" ? undefined : scrub(args.description);
      const seq = await writeWidget(deps, api.conversationId, "[widget]", { kind: "html", title, ...(description === undefined ? {} : { description }), html: scrub(args.html) });
      return text(`Widget rendered inline (#${seq}): ${title}`);
    },
  });

  const chart = defineTool({
    name: RENDER_CHART_TOOL,
    description:
      "Show the owner a chart inline in this conversation on the page, drawn natively: chart_type bar, pie or line, a title, an optional description and 1 to 50 points, each a label and a number. Only the page shows it; Telegram and voice do not. Returns a receipt.",
    parameters: obj({
      chart_type: oneOf(CHART_TYPES),
      title: str({ minLength: 1, maxLength: TITLE_CHARS }),
      description: opt(str({ maxLength: DESCRIPTION_CHARS })),
      data: arr(obj({ label: str({ minLength: 1, maxLength: LABEL_CHARS }), value: num() }), { minItems: 1, maxItems: GENUI_CHART_MAX_POINTS }),
    }),
    replay: "unsafe",
    deferred: true,
    execute: async (args, api) => {
      if (!(CHART_TYPES as readonly string[]).includes(args.chart_type)) return text("refused: chart_type is not bar, pie or line.");
      const refused = headerRefusal(args.title, args.description);
      if (refused !== undefined) return text(refused);
      if (!Array.isArray(args.data) || args.data.length === 0) return text("refused: data is empty.");
      if (args.data.length > GENUI_CHART_MAX_POINTS) return text(`refused: data has more than ${GENUI_CHART_MAX_POINTS} points.`);
      const bad = args.data.findIndex((point) => typeof point.label !== "string" || point.label.trim() === "" || point.label.length > LABEL_CHARS
        || typeof point.value !== "number" || !Number.isFinite(point.value));
      if (bad !== -1) return text(`refused: point ${bad} needs a label of 1 to ${LABEL_CHARS} characters and a finite value.`);
      const title = scrub(args.title);
      const description = args.description === undefined || args.description === "" ? undefined : scrub(args.description);
      const data: ChartPoint[] = args.data.map((point) => ({ label: scrub(point.label), value: point.value }));
      const seq = await writeWidget(deps, api.conversationId, "[chart]", { kind: "chart", chartType: args.chart_type, title, ...(description === undefined ? {} : { description }), data });
      return text(`Chart rendered inline (#${seq}): ${title}`);
    },
  });

  return [widget, chart] as const;
}
