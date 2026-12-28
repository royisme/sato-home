// Deferred tool activation (k-activetools-1). A deferred tool that a brain turn loads, through `tool_search` or by
// calling it directly before it was loaded, brings its companions along (the web pair, the widget trio, the provider
// tools) when the conversation may call them. What a conversation has loaded stays loaded on its later turns, so its
// declared tools only grow between turns and a provider can keep serving the same prefix from its cache; a `reset` or
// a `compact_conversation` of that conversation clears the set, and its next turn starts lean again. A call to a
// deferred tool that was not loaded yet comes back from pi's loop as "Tool <name> not found"; before the next round
// the turn activates the tool and rewrites that result into a retry instruction.
// The store lives in memory: a restart forgets it, and the conversation's next turn starts lean.
//
// Caller: `controller/tool-runtime.ts` (store, companions) and `controller/turn.ts` (`prepareNextTurn`).

import type { Message } from "@earendil-works/pi-ai";
import { BROWSER_TOOL_NAMES } from "../agent/browser-tools";
import type { Conv } from "../coordinator/journal";

/** The tools a loaded deferred tool brings along, each only when the conversation may call it. */
export const TOOL_COMPANIONS: Readonly<Record<string, readonly string[]>> = {
  web_search: ["web_fetch"],
  web_fetch: ["web_search"],
  render_widget: ["widget_guidelines", "render_chart"],
  render_chart: ["render_widget", "widget_guidelines"],
  widget_guidelines: ["render_widget", "render_chart"],
  provider_list: ["provider_save", "provider_remove", "provider_test", "provider_key"],
  provider_save: ["provider_list", "provider_test", "provider_key"],
  provider_test: ["provider_list", "provider_save", "provider_key"],
  provider_key: ["provider_list", "provider_save", "provider_test"],
  // k-browsertools-1: loading any browser tool brings the other five.
  ...Object.fromEntries(BROWSER_TOOL_NAMES.map((name) => [name, BROWSER_TOOL_NAMES.filter((other) => other !== name)])),
};

/** `names` that are in `allowedNames`, each followed by its allowed companions, without repeats, in order. */
export function expandCompanions(names: Iterable<string>, allowedNames: ReadonlySet<string>): string[] {
  const expanded = new Set<string>();
  for (const name of names) {
    if (!allowedNames.has(name)) continue;
    expanded.add(name);
    for (const companion of TOOL_COMPANIONS[name] ?? []) if (allowedNames.has(companion)) expanded.add(companion);
  }
  return [...expanded];
}

export type ActiveToolStore = ReturnType<typeof createActiveToolStore>;

/** The deferred tools each conversation has loaded, in the order they were first loaded; it only grows until `clear`. */
export function createActiveToolStore() {
  const sets = new Map<Conv, Set<string>>();
  return {
    loaded: (conv: Conv): readonly string[] => [...(sets.get(conv) ?? [])],
    remember(conv: Conv, names: Iterable<string>): void {
      const set = sets.get(conv) ?? new Set<string>();
      for (const name of names) set.add(name);
      if (set.size > 0) sets.set(conv, set);
    },
    clear(conv: Conv): void {
      sets.delete(conv);
    },
  };
}

type ToolResult = Extract<Message, { role: "toolResult" }>;

/** The text pi's loop gives a call to a tool the round did not offer (pi-agent-core dist/agent-loop.js). */
const notFound = (name: string): string => `Tool ${name} not found`;

/** The text a recovered call's result carries instead. */
export const loadedNow = (name: string): string =>
  `Tool '${name}' was not loaded yet; it is loaded now. Call it again with the same input.`;

const isNotFound = (message: Message): message is ToolResult =>
  message.role === "toolResult"
  && message.isError
  && message.content.length === 1
  && message.content[0]?.type === "text"
  && message.content[0].text === notFound(message.toolName);

/**
 * The messages with each "not found" result at or after `fromIndex` rewritten when `activate` loads its tool now;
 * `activate` returns the names it loaded, `[]` for a tool unknown or not allowed here, which stays untouched.
 * The given array comes back unchanged when nothing was recovered.
 */
export function recoverDeferredToolResults(
  messages: Message[],
  fromIndex: number,
  activate: (name: string) => string[],
): { messages: Message[]; recovered: string[] } {
  const recovered: string[] = [];
  let next: Message[] | undefined;
  for (let index = Math.max(0, fromIndex); index < messages.length; index += 1) {
    const message = messages[index]!;
    if (!isNotFound(message)) continue;
    if (!recovered.includes(message.toolName) && activate(message.toolName).length === 0) continue;
    if (!recovered.includes(message.toolName)) recovered.push(message.toolName);
    next ??= [...messages];
    next[index] = { ...message, content: [{ type: "text", text: loadedNow(message.toolName) }] };
  }
  return { messages: next ?? messages, recovered };
}
