// Purpose: render_widget and render_chart validate their input, scrub secrets, write one `widget` row into the calling
// conversation's journal and keep it out of the model's history (k-webui-genui-1); no model is called.
import { afterEach, expect, test } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, ToolExecutionApi, ToolExecutionResult, ToolPark } from "@earendil-works/pi-durable";
import { createJournal, type Conv } from "../coordinator/journal";
import { openDb, type OpenedDb } from "../db/open";
import { outputText } from "./conversation-fixture";
import { createGenUiTools, GENUI_CHART_MAX_POINTS, GENUI_HTML_CAP, RENDER_CHART_TOOL, RENDER_WIDGET_TOOL } from "./genui-tools";

const AT = Date.parse("2026-12-26T10:00:00Z");
const SECRET = "very-secret-env-value-123456";
const opened: OpenedDb[] = [];
afterEach(async () => {
  for (const db of opened.splice(0)) await db.close();
});

type AnyTool = {
  name: string;
  deferred?: boolean;
  replay?: string;
  execute(args: Record<string, unknown>, api: ToolExecutionApi, toolContext: typeof BACKGROUND_CONTEXT): Promise<ToolExecutionResult | ToolPark>;
};

async function setup(conv: Conv = "chat") {
  const db = await openDb(":memory:");
  opened.push(db);
  const tools = createGenUiTools({ database: db.database, convOf: () => conv, envValues: () => [SECRET], now: () => AT }) as unknown as readonly AnyTool[];
  const named = (name: string) => tools.find((tool) => tool.name === name)!;
  const api = { callId: "call-1", conversationId: 1 as ConversationId } as unknown as ToolExecutionApi;
  const call = async (name: string, args: Record<string, unknown>) => outputText(await named(name).execute(args, api, BACKGROUND_CONTEXT));
  const rows = () => db.database.all<{ seq: number; at: number; kind: string; conv: string; payload: string }>("SELECT * FROM ha_events ORDER BY seq");
  return { db, tools, named, call, rows, journal: createJournal(db.database, () => AT) };
}

test("both tools are deferred and unsafe to replay", async () => {
  const s = await setup();
  expect(s.tools.map((tool) => tool.name)).toEqual([RENDER_WIDGET_TOOL, RENDER_CHART_TOOL]);
  for (const tool of s.tools) {
    expect(tool.deferred).toBe(true);
    expect(tool.replay).toBe("unsafe");
  }
});

test("render_widget writes one scrubbed widget row into the calling conversation, and history leaves it out", async () => {
  const s = await setup("chat");
  const said = await s.journal.add({ kind: "owner_said", conv: "chat", payload: { text: "show me" } });
  const answer = await s.call(RENDER_WIDGET_TOOL, { title: "Card", description: `key ${SECRET}`, html: `<p>${SECRET}</p><p>sk-abcdefghijklmnop</p>` });
  const rows = await s.rows();
  const row = rows.at(-1)!;
  expect(answer).toBe(`Widget rendered inline (#${row.seq}): Card`);
  expect(row.kind).toBe("widget");
  expect(row.conv).toBe("chat");
  expect(row.at).toBe(AT);
  expect(row.payload).not.toContain(SECRET);
  expect(row.payload).not.toContain("sk-abcdefghijklmnop");
  expect(JSON.parse(row.payload)).toEqual({ text: "[widget] Card", widget: { kind: "html", title: "Card", description: "key [secret]", html: "<p>[secret]</p><p>[secret]</p>" } });
  expect((await s.journal.history("chat", 10_000)).map((event) => event.seq)).toEqual([said]);
  expect((await s.journal.pending("chat")).lines).toBe(1);
});

test("render_widget refuses an empty or long title, a long description and an empty or oversized html, writing nothing", async () => {
  const s = await setup();
  expect(await s.call(RENDER_WIDGET_TOOL, { title: " ", html: "<p>x</p>" })).toBe("refused: title is empty.");
  expect(await s.call(RENDER_WIDGET_TOOL, { title: "x".repeat(121), html: "<p>x</p>" })).toContain("refused: title");
  expect(await s.call(RENDER_WIDGET_TOOL, { title: "t", description: "d".repeat(401), html: "<p>x</p>" })).toContain("refused: description");
  expect(await s.call(RENDER_WIDGET_TOOL, { title: "t", html: "  " })).toBe("refused: html is empty.");
  expect(await s.call(RENDER_WIDGET_TOOL, { title: "t", html: "x".repeat(GENUI_HTML_CAP + 1) })).toContain("refused: html is longer");
  expect(await s.rows()).toEqual([]);
});

test("render_chart writes a chart row with its points, scrubbing labels", async () => {
  const s = await setup("telegram");
  const data = [{ label: "Mon", value: 3 }, { label: SECRET, value: -1.5 }];
  const answer = await s.call(RENDER_CHART_TOOL, { chart_type: "bar", title: "Week", data });
  const row = (await s.rows()).at(-1)!;
  expect(answer).toBe(`Chart rendered inline (#${row.seq}): Week`);
  expect(row.conv).toBe("telegram");
  expect(JSON.parse(row.payload)).toEqual({ text: "[chart] Week", widget: { kind: "chart", chartType: "bar", title: "Week", data: [{ label: "Mon", value: 3 }, { label: "[secret]", value: -1.5 }] } });
});

test("render_chart refuses a bad type, no points, too many points and a point that is not finite", async () => {
  const s = await setup();
  expect(await s.call(RENDER_CHART_TOOL, { chart_type: "radar", title: "t", data: [{ label: "a", value: 1 }] })).toContain("refused: chart_type");
  expect(await s.call(RENDER_CHART_TOOL, { chart_type: "pie", title: "t", data: [] })).toBe("refused: data is empty.");
  const many = Array.from({ length: GENUI_CHART_MAX_POINTS + 1 }, (_, index) => ({ label: `p${index}`, value: index }));
  expect(await s.call(RENDER_CHART_TOOL, { chart_type: "line", title: "t", data: many })).toContain("more than 50 points");
  expect(await s.call(RENDER_CHART_TOOL, { chart_type: "line", title: "t", data: [{ label: "a", value: Number.NaN }] })).toContain("refused: point 0");
  expect(await s.call(RENDER_CHART_TOOL, { chart_type: "line", title: "t", data: [{ label: "", value: 1 }] })).toContain("refused: point 0");
  expect(await s.rows()).toEqual([]);
});
