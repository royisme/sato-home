// Purpose: a realistic read-only transcript through the real pi approval hook raises no approval dialog.
import { expect, test } from "bun:test";
import approvalExtension from "../executor/pi-approval-ext";

type Handler = Parameters<Parameters<typeof approvalExtension>[0]["on"]>[1];

// Replay tool calls through the actual approval hook; no shell command or provider is executed.
const transcript = [
  { toolName: "read", input: { path: "package.json" } },
  { toolName: "read", input: { path: "apps/gateway/src/claude/policy.ts" } },
  ...[
    "ls -la apps",
    "cat package.json",
    "head -20 README.md",
    "tail -n 20 CHANGELOG.md",
    "wc -l apps/gateway/src/claude/policy.ts",
    "grep -rn TODO apps",
    "rg --files apps/gateway",
    "rg -n 'export|import' apps/gateway/src",
    "find . -maxdepth 2 -type d",
    "pwd",
    "echo done",
    "git status --porcelain",
    "git diff --stat",
    "git log --oneline -5",
    "git show HEAD",
    "git branch --list",
    "ls 2>/dev/null && git status",
    "ls >/dev/null 2>&1",
  ].map((command) => ({ toolName: "bash", input: { command } })),
];

test("a scripted twenty-call read transcript produces zero approval dialogs", async () => {
  let handler: Handler | undefined;
  approvalExtension({ on: (_event, callback) => { handler = callback; } });
  if (!handler) throw new Error("the extension registered no tool_call hook");
  let approvals = 0;
  const ctx = { ui: { confirm: async () => { approvals += 1; return false; } } };
  const blocked = [];
  expect(transcript).toHaveLength(20);
  for (const [at, call] of transcript.entries()) {
    const result = await handler({ ...call, toolCallId: `transcript-${at + 1}` }, ctx);
    if (result) blocked.push({ call, result });
  }
  expect(approvals).toBe(0);
  expect(blocked).toEqual([]);
});
