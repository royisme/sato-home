// Proves language detection by script, the remembered spoken language and that every host line carries its summary.
import { expect, test } from "bun:test";
import { HOST_LINES, langOf, SpokenLanguage } from "./host-lines";

test("langOf reads the script: Han wins, then any Latin letter, else undefined", () => {
  expect(langOf("可以")).toBe("zh");
  expect(langOf("ok")).toBe("en");
  expect(langOf("123")).toBeUndefined();
  expect(langOf("ok 可以")).toBe("zh");
});

test("SpokenLanguage keeps the last language the owner spoke", () => {
  const spoken = new SpokenLanguage("zh");
  spoken.heard("yes please");
  expect(spoken.current).toBe("en");
  spoken.heard("…");
  expect(spoken.current).toBe("en");
});

test("every host line carries the summary passed", () => {
  const summary = "bun test apps/gateway";
  for (const lines of [HOST_LINES.zh, HOST_LINES.en]) {
    expect(lines.approvalAsk(summary, "normal")).toContain(summary);
    expect(lines.approvalAsk(summary, "high")).toContain(summary);
    expect(lines.confirm(summary)).toContain(summary);
    expect(lines.reminder(summary)).toContain(summary);
  }
});
