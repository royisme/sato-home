// The fixed lines of both languages (`voice/fixed-lines.ts`, s-i18n-gw): every language has every
// key, and the English lines are exactly today's texts (copied below, so a drift shows here).
// Caller: `bun test`.

import { expect, test } from "bun:test";
import { FIXED_LINES } from "./fixed-lines";

/** The old English constants, copied here verbatim: en must not drift from them. */
const OLD = {
  approvalNote: "Answer with the buttons below, or by voice when you are back.",
};

// Every language carries every fixed line, so no owner hears a missing text.
test("both languages carry every line", () => {
  for (const lines of [FIXED_LINES.en, FIXED_LINES.zh]) {
    expect(lines.approvalNote).not.toBe("");
    expect(typeof lines.approvalResult).toBe("function");
    for (const decision of ["allow", "deny", "expired"] as const) {
      expect(lines.approvalResult(decision)).not.toBe("");
    }
    expect(lines.checksPassed("bun test")).toContain("bun test");
    expect(lines.checksFailed("bun test", 1)).toContain("bun test");
    expect(lines.checksFailed("bun test", 1)).toContain("1");
  }
});

test("the two check lines name the verdict, not the model (s-real-1)", () => {
  expect(FIXED_LINES.en.checksPassed("bun test")).toBe("The checks passed (bun test).");
  expect(FIXED_LINES.en.checksFailed("bun test", 1)).toBe("The checks failed (bun test, exit 1).");
  expect(FIXED_LINES.zh.checksPassed("bun test")).toBe("检查通过了（bun test）。");
  expect(FIXED_LINES.zh.checksFailed("bun test", 1)).toBe("检查没通过（bun test，退出码 1）。");
});

// The English catalog texts must not drift from the copies above.
test("the English lines are exactly today's texts", () => {
  expect(FIXED_LINES.en.approvalNote).toBe(OLD.approvalNote);
});
