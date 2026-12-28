// Purpose: widget_guidelines is a deferred, replay-safe tool that returns the frame's core contract (the page's theme variables and sendPrompt) and each requested module once (k-almatools-1).
import { expect, test } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { outputText } from "./conversation-fixture";
import { createWidgetGuidelinesTool, WIDGET_CORE, WIDGET_GUIDELINES_TOOL, WIDGET_MODULE_TEXT } from "./widget-guidelines";

const api = {} as ToolExecutionApi; // The tool uses no call state.
const tool = createWidgetGuidelinesTool();
const call = async (args: { modules?: ("chart" | "diagram" | "interactive" | "mockup")[] }) => outputText(await tool.execute(args, api, BACKGROUND_CONTEXT));

test("the tool is deferred and replay-safe under its name", () => {
  expect(tool.name).toBe(WIDGET_GUIDELINES_TOOL);
  expect(tool.deferred).toBe(true);
  expect(tool.replay).toBe("safe");
});

test("no modules returns the core contract alone, naming the page's theme variables and sendPrompt", async () => {
  const out = await call({});
  expect(out).toBe(WIDGET_CORE);
  for (const name of ["--background", "--foreground", "--primary", "--primary-foreground", "--muted", "--muted-foreground", "--border", "--radius", "--chart-1", "--chart-5"]) {
    expect(out).toContain(`var(${name})`);
  }
  expect(out).toContain("window.sendPrompt(text)");
});

test("requested modules follow the core once each, in the order asked", async () => {
  expect(await call({ modules: ["diagram", "chart", "diagram"] })).toBe([WIDGET_CORE, WIDGET_MODULE_TEXT.diagram, WIDGET_MODULE_TEXT.chart].join("\n\n"));
});
