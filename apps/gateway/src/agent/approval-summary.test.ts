// Proves an approval request is summarised as one short line from its tool and input, with a fallback for input that is not JSON.
import { expect, test } from "bun:test";
import { commandSummary } from "./approval-summary";

test("a Bash command is the command itself", () => {
  expect(commandSummary("approval", "Bash", '{"command":"bun test apps/gateway"}')).toBe("bun test apps/gateway");
});

test("a long command is cut to 80 characters ending in an ellipsis", () => {
  const command = "x".repeat(120);
  const summary = commandSummary("approval", "Bash", JSON.stringify({ command }));
  expect(summary).toHaveLength(80);
  expect(summary.endsWith("…")).toBe(true);
  expect(summary.slice(0, 79)).toBe(command.slice(0, 79));
});

test("a file write names its tool and file", () => {
  expect(commandSummary("approval", "Write", '{"file_path":"src/a.ts","content":"x"}')).toBe("Write src/a.ts");
});

test("a path field works like a file_path", () => {
  expect(commandSummary("approval", "Read", '{"path":"src/b.ts"}')).toBe("Read src/b.ts");
});

test("the time cap has no tool and no input", () => {
  expect(commandSummary("time_cap", null, null)).toBe("time cap");
});

test("input that is not JSON falls back to the tool", () => {
  expect(commandSummary("approval", "Edit", "not json")).toBe("Edit");
});
