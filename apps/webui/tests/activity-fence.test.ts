// Purpose: a style fence (k-webui-uxfix-1): the room's activity line keeps the composer's centred column
// (`min(768px` wide, auto side margins) and the timeline notes stay centred, so loading feedback cannot drift
// back to the room's far left edge.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const css = readFileSync(fileURLToPath(new URL("../src/app.css", import.meta.url)), "utf8");

/** The body of the first rule whose selector line ends with `selector {`. */
function ruleOf(selector: string): string {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) return "";
  return css.slice(start, css.indexOf("}", start));
}

it("keeps the activity line in the composer's centred column", () => {
  const rule = ruleOf(".webui-room-column > .webui-activity");
  expect(rule).toContain("width: min(var(--ha-chat-column), calc(100% - 2 * var(--conv-gutter)));");
  expect(rule).toMatch(/margin: 0 auto 4px;/);
  expect(rule).toContain("box-sizing: border-box;");
});

it("centres the timeline's loading and empty notes in the room's column", () => {
  const rule = ruleOf(".webui-room-note");
  expect(rule).toContain("max-width: var(--ha-chat-column);");
  expect(rule).toContain("margin-inline: auto;");
});
