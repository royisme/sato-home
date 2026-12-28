// The icon of a tool call, by the tool's name (k-webui-icons-1). Names are compared in lower case, because pi and
// Claude Code spell theirs differently. A name that matches nothing, such as an MCP tool's, gets the wrench.
//
// Callers: `TaskStream.tsx`, one icon per row.
import { Code, FilePen, FileText, Globe, type Icon, Terminal, Wrench } from "./ui";

const BY_NAME: Record<string, Icon> = {
  bash: Terminal,
  host_exec: Terminal,
  run_feature: Code,
  web_search: Globe,
  web_fetch: Globe,
  websearch: Globe,
  webfetch: Globe,
  edit: FilePen,
  write: FilePen,
  hashline_edit: FilePen,
  home_write: FilePen,
  read: FileText,
  grep: FileText,
  glob: FileText,
  hashline_read: FileText,
  home_read: FileText,
};

/** A command that runs a program of the agent's, not a shell tool. */
const RUNS_CODE = /^\s*(python3?|node|bun|deno|uv run)\s/;

/** The icon for `tool`; `summary` is the call's one line, which for a command is the command. */
export function toolIcon(tool: string, summary: string): Icon {
  const name = tool.toLowerCase();
  if (name.startsWith("browser_")) return Globe;
  const icon = BY_NAME[name] ?? Wrench;
  return icon === Terminal && RUNS_CODE.test(summary) ? Code : icon;
}
