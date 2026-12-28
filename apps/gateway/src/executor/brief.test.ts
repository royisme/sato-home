// Purpose: both backends share ordered task facts, native library notes and a bounded tool-note list; only pi gets the stall contract.

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DELIVERABLE_NOTE } from "../agent/deliverables";
import { FEATURES_NOTE } from "../agent/features";
import { SKILL_NOTE } from "../agent/skill-loop";
import { NOTES_DIR, toolNotes } from "../agent/tool-notes";
import { STALL_MS, TOOL_STALL_MS, TOOL_TIMEOUT_SLACK_MS } from "../agent/stall";
import { brief, MCP_NOTE, PROGRESS_NOTE, VERIFY_NOTE, type BriefInput } from "./brief";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const library = () => {
  const root = mkdtempSync(join(tmpdir(), "brief-lib-"));
  dirs.push(root);
  return root;
};

test("the brief states the working directory and the host's verification contract", () => {
  const text = brief({ objective: "Do it", constraints: [], acceptance: [], cwd: "/w/task" }, "pi");
  expect(text).toContain("The task's working directory is /w/task.");
  expect(text).toContain("The host runs no check when the task ends; the owner learns what was checked only from your result.");
});

test("the brief states the stall watchdog's limits from agent/stall.ts and teaches no step", () => {
  const text = brief({ objective: "Do it", constraints: [], acceptance: [] }, "pi");
  expect(text).toContain(
    `If the task shows no activity (a message, a tool call, a tool's output or a report_progress call) for ${STALL_MS / 60000} minutes with no tool call running, ${TOOL_STALL_MS / 60000} minutes while a tool call without a timeout runs, or a bash call's timeout plus ${TOOL_TIMEOUT_SLACK_MS / 60000} minute, the host asks the owner whether to keep waiting; a routine ends instead.`,
  );
  expect(text).not.toContain("1-2" + " minutes");
  expect(text).not.toContain("background");
});

test("both backends send one brief; only pi gets the silence-limit sentence and the features note", () => {
  const root = library();
  mkdirSync(join(root, NOTES_DIR));
  writeFileSync(join(root, NOTES_DIR, "rg.md"), "# rg: searches text.\n");
  const input: BriefInput = {
    objective: "Do it", constraints: ["Stay local", "No model"], acceptance: ["Done"],
    cwd: "/w/task", skillRoot: root, featuresRoot: "/w/features", sharedKeyNames: ["ALPHA_KEY", "BETA_KEY"],
  };
  const pi = brief(input, "pi");
  const claude = brief(input, "claude");
  expect(claude).not.toContain(PROGRESS_NOTE);
  expect(claude).not.toContain("Features:");
  expect(pi).toBe([
    "Do it", "Constraints:\n- Stay local\n- No model", "Acceptance:\n- Done", PROGRESS_NOTE,
    "The task's working directory is /w/task.", VERIFY_NOTE, DELIVERABLE_NOTE, SKILL_NOTE(root),
    toolNotes(root),
    FEATURES_NOTE("/w/features", ["ALPHA_KEY", "BETA_KEY"]),
  ].join("\n\n"));
  expect(pi).toContain("Keys the owner shared, each under its own name in a feature's environment: ALPHA_KEY, BETA_KEY.");
  expect(brief({ ...input, sharedKeyNames: [] }, "pi")).toContain("Keys the owner shared: none.");
});

// Purpose: a brief loads a fresh host-built list, not note bodies, and reports an over-cap prefix.
test("the brief carries the library's bounded tool-note list", () => {
  const root = library();
  const input: BriefInput = { objective: "Do it", constraints: [], acceptance: [], skillRoot: root };
  const withoutNotes = brief(input, "pi");
  expect(withoutNotes).not.toContain("Tool notes:");
  const dir = join(root, NOTES_DIR);
  mkdirSync(dir);
  expect(brief(input, "pi")).toBe(`${withoutNotes}\n\n${toolNotes(root)}`);
  expect(brief(input, "pi")).toEndWith("(no notes yet)");
  writeFileSync(join(dir, "a.md"), "# 中文 42 `code` https://example.com/a file.ts\nBODY_NOT_LOADED");
  writeFileSync(join(dir, "b.md"), "## B\n");
  expect(brief(input, "pi")).toEndWith("- a: 中文 42 `code` https://example.com/a file.ts\n- b: B");
  expect(brief(input, "pi")).not.toContain("BODY_NOT_LOADED");
  for (let i = 0; i < 40; i++) writeFileSync(join(dir, `n${i}.md`), `# ${"x".repeat(140)}`);
  expect(brief(input, "pi")).toBe(`${withoutNotes}\n\n${toolNotes(root)}`);
  expect(brief(input, "pi")).toContain("more notes are not listed");
});

// Purpose (k-ext-1): pi's brief states the agent's MCP file and what this task's load guard did, as a fact; the Claude backend gets no MCP note.
test("the MCP note names the file and the servers that passed or were refused, or why the file gave none", () => {
  const file = "/w/run/home/mcp.json";
  const input: BriefInput = {
    objective: "Do it", constraints: [], acceptance: [],
    mcp: {
      file,
      plan: {
        servers: [{ name: "notes", entry: { command: "node" } }, { name: "docs", entry: { url: "https://example.com/mcp" } }],
        refused: [{ name: "admin", reason: "command: Bash: privilege escalation (sudo)" }],
      },
    },
  };
  const pi = brief(input, "pi");
  expect(pi).toEndWith(MCP_NOTE(file, input.mcp!.plan));
  expect(pi).toContain(`MCP servers: your servers are the "mcpServers" of ${file}, in pi's mcp.json format;`);
  expect(pi).toContain("name a variable ($NAME or ${NAME}) outside PATH, HOME, TMPDIR and LANG, or that has an \"auth\" field, is not started.");
  expect(pi).toEndWith("Tools are named mcp__<server>__<tool>. This task: notes, docs passed the check; admin refused: command: Bash: privilege escalation (sudo).");
  expect(brief(input, "claude")).not.toContain("MCP servers:");
  expect(MCP_NOTE(file, { servers: [], refused: [], missing: true })).toEndWith("mcp__<server>__<tool>. The file does not exist.");
  expect(MCP_NOTE(file, { servers: [], refused: [], error: `${file}: JSON Parse error` }))
    .toEndWith(`mcp__<server>__<tool>. The file was not read: ${file}: JSON Parse error.`);
  expect(MCP_NOTE(file, { servers: [], refused: [] })).toEndWith("Tools are named mcp__<server>__<tool>.");
});
