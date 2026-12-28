// The instant tool allow-list (k-ctltools-1), used by the coordinator runtime and its context wiring.
// The old durable conversation continues to use the full registry. Tests may supply any registry.

import { BROWSER_TOOL_NAMES } from "../agent/browser-tools";
import type { Conv } from "../coordinator/journal";

/** Pi tools built per brain turn, never installed in the shared registry (k-braintools-2). */
/** k-brainsearch-1: `glob` and `grep` follow the four, read-only and fenced to the run directory. */
/** k-hashline-1: `hashline_read` and `hashline_edit` follow them, fenced the same way. */
export const BRAIN_TOOLS = ["read", "write", "edit", "bash", "glob", "grep", "hashline_read", "hashline_edit"] as const;

/** Exact names offered to coordinator turns; all read or write the gateway's own records. */
export const CONTROLLER_TOOLS: readonly string[] = [
  "start_task", "get_task_status", "steer_task", "cancel_task", "choose_task", "confirm_task", "answer_task", "open_artifact", "reset",
  "memory_append", "memory_edit", "memory_search", "memory_read",
  // k-libuse-1: the host's records of library reads, writes and runs.
  "library_facts",
  "add_reminder", "list_reminders", "cancel_reminder",
  "add_routine", "list_routines", "cancel_routine", "set_routine_title",
  // k-self-1: an input to another of the agent's conversations.
  "post_note",
  // k-wakenext-1: the agent's next timer wake in `self`.
  "set_next_wake",
  // k-convread-1: the lines of any conversation, read from the journal.
  "conversation_read",
  // k-almatools-1: a substring search over the same lines, and one skill of the library read in full.
  "conversation_search", "skill_read",
  // k-compact-1: the agent's own summary of a conversation.
  "compact_conversation",
  "home_read", "home_write", "set_wait_lines", "set_task_model", "set_voice_provider", "tool_search",
  // k-ctltools-1: the gateway alone holds the image refs the vision reader needs.
  "ask_role",
  // k-provtools-1: the brain's five provider tools, deferred until `tool_search` loads them.
  "provider_list", "provider_save", "provider_remove", "provider_test", "provider_key",
  // k-proactive-1: durable cross-day proposal card backed by isolated staging or checked argv.
  "propose_action",
  // k-ptc-1, k-wave4wire-1: a deferred batch of tool calls; it runs steps only while ptc.enabled is on.
  "run_tool_batch",
  // k-webui-genui-1: deferred inline widgets and charts the page renders; they write one journal row each.
  "render_widget", "render_chart",
  // k-almatools-1: the widget frame's facts, deferred beside the widget tools.
  "widget_guidelines",
  // k-webtools-1: deferred web tools, loaded through `tool_search` when a turn needs the internet.
  "web_search", "web_fetch",
  // k-browsertools-1: the deferred browser preview suite, refused while browser.enabled is off.
  ...BROWSER_TOOL_NAMES,
];

// k-ctltools-1: channel tools deliver this conversation's own output, as reply text does.
// k-devctl-1: the device door and the allow-list share the device tools' prefixes.
// k-brainmcp-1: `mcp__` tools come from the agent's MCP servers, deferred in the catalog.
export const DEVICE_PREFIXES = ["device_", "board_"] as const;
export const CONTROLLER_PREFIXES = ["telegram_", ...DEVICE_PREFIXES, "mcp__"] as const;

/**
 * Whether a tool is declared to brain turns at all (k-crossprefix-1): the same list in every
 * conversation, so the declared tools are one byte-identical prefix that every conversation's
 * prompt cache shares. Whether a call may run in a given conversation is `isControllerTool`.
 */
export const isDeclaredControllerTool = (name: string): boolean =>
  CONTROLLER_TOOLS.includes(name) || CONTROLLER_PREFIXES.some((prefix) => name.startsWith(prefix));

/**
 * The per-conversation gate for running a call and for deferred discovery (k-crossprefix-1). `self`
 * may call no `telegram_` tool: every word the owner reads on a channel comes from a turn of that
 * channel's conversation, and `post_note` asks for such a turn (k-self-1). A thread may call what
 * `telegram` may, the `telegram_` tools too, which send into its topic when it has a live one
 * (k-tgtopic-1); it has no timer of its own, so `set_next_wake` stays with `self`.
 */
export const isControllerTool = (name: string, conv: Conv): boolean =>
  isDeclaredControllerTool(name)
  && !(conv === "self" && name.startsWith("telegram_"))
  && !(name === "set_next_wake" && conv !== "self");
