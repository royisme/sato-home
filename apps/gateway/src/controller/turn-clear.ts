// Step-boundary clearing of large in-turn tool results (k-turnclear-1). A brain turn of several rounds carries every
// earlier round's tool results in its context (L4), so the request grows with each call. Before a round, the clearer
// replaces the text of older large L4 `toolResult` messages with one fixed placeholder line that names the call, the
// tool, the original length and the turn's trace file, where the scrubbed result stays readable. Only messages at an
// index at or past `baseMessageCount` (the system message, the history and the trigger, L0-L3) are inspected, so the
// prefix the turn started with never changes. The newest `keepRecent` results stay whole.
// The frontier only moves forward: a result once cleared keeps the same placeholder bytes on every later round, and
// a result left whole behind the frontier is never cleared later, so each round's request keeps the previous
// round's request as its prefix and a provider can serve it from its cache. The frontier moves only when a step
// reclaims at least `minSavingsChars`, so small gains never break the cache.
// The placeholders sent to the model reach the prompt record (rule K8) through `clearedLines`.
// With an overflow store (k-toolrepair-1), a cleared result's whole text is also saved there once, when its step
// commits, and its placeholder ends with `, file=<path>` so the brain's `read` can open it; a result that already
// names an overflow file is not saved again. Without a store the placeholder is exactly as before.
//
// Caller: controller/turn.ts (`prepareNextTurn`, the round's `recordPrompt` and `controller_round` line).

import type { Message } from "@earendil-works/pi-ai";
import type { OverflowStore } from "../agent/overflow-store";

/** Total L4 tool result text, in characters, above which a step may clear (about 16K-20K tokens). */
export const CLEAR_TRIGGER_CHARS = 48_000;
/** The newest L4 tool results that always stay whole. */
export const CLEAR_KEEP_RECENT = 3;
/** A tool result shorter than this is never cleared. */
export const CLEAR_MIN_RESULT_CHARS = 600;
/** A step clears only when it reclaims at least this many characters. */
export const CLEAR_MIN_SAVINGS_CHARS = 16_000;

export type ToolResult = Extract<Message, { role: "toolResult" }>;

export type TurnClearOptions = {
  /** The context's message count at the turn's start: the system message, the history and the trigger. */
  baseMessageCount: number;
  /** The turn's trace file relative to the persona home, `turns/<safeConv>/<seq>.jsonl`. */
  tracePath: string;
  triggerChars?: number;
  keepRecent?: number;
  minResultChars?: number;
  minSavingsChars?: number;
  /** Where a cleared result's whole text is saved, named in its placeholder (k-toolrepair-1); absent: no file. */
  overflow?: OverflowStore;
};

/** A path inside the overflow store's directory, which marks a result that already points to a saved file. */
export const OVERFLOW_MARK = ".overflow/";

export type TurnClearResult = {
  /** The messages to send: the given ones with every frozen placeholder applied. */
  messages: Message[];
  /** L4 tool result text in characters, after clearing. */
  totalL4Chars: number;
  /** Tool results cleared so far in this turn. */
  clearedCount: number;
  /** Tool results this step cleared. */
  newlyCleared: number;
};

/** The characters of a message's text blocks. */
export const textChars = (message: ToolResult): number =>
  message.content.reduce((sum, block) => sum + (block.type === "text" ? block.text.length : 0), 0);

/** The message with its text blocks replaced by one block holding `text`, where the first text block was; other blocks stay. */
export const withText = (message: ToolResult, text: string): ToolResult => {
  const content: ToolResult["content"] = [];
  let placed = false;
  for (const block of message.content) {
    if (block.type !== "text") content.push(block);
    else if (!placed) {
      content.push({ type: "text", text });
      placed = true;
    }
  }
  if (!placed) content.push({ type: "text", text });
  return { ...message, content };
};

/** The fixed placeholder line of a cleared result; k-context-overflow-1's emergency trim writes the same line. */
export const clearedLine = (message: ToolResult, chars: number, tracePath: string, file?: string): string =>
  `[cleared tool result: call=${message.toolCallId}, tool=${message.toolName}, chars=${chars}, trace=${tracePath}${file === undefined ? "" : `, file=${file}`}]`;

/** The result's whole text saved to the store, best effort (E3): a failed save, no store, or a text that already names a saved file gives none. */
export const saveWhole = (overflow: OverflowStore | undefined, message: ToolResult): string | undefined => {
  const text = message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
  if (overflow === undefined || text.includes(OVERFLOW_MARK)) return undefined;
  try {
    return overflow.save(text, "txt").path;
  } catch {
    return undefined;
  }
};

export function createTurnClearer(options: TurnClearOptions) {
  const triggerChars = options.triggerChars ?? CLEAR_TRIGGER_CHARS;
  const keepRecent = options.keepRecent ?? CLEAR_KEEP_RECENT;
  const minResultChars = options.minResultChars ?? CLEAR_MIN_RESULT_CHARS;
  const minSavingsChars = options.minSavingsChars ?? CLEAR_MIN_SAVINGS_CHARS;
  /** The count of L4 tool results up to which clearing is decided. */
  let frontier = 0;
  /** L4 tool result ordinal -> its fixed placeholder line. */
  const cleared = new Map<number, string>();

  /** The message index of each L4 tool result, in order. */
  const l4Indexes = (messages: readonly Message[]): number[] => {
    const found: number[] = [];
    for (let index = options.baseMessageCount; index < messages.length; index += 1) {
      if (messages[index]!.role === "toolResult") found.push(index);
    }
    return found;
  };

  const placeholder = (message: ToolResult, chars: number, file?: string): string => clearedLine(message, chars, options.tracePath, file);
  const savedFile = (message: ToolResult): string | undefined => saveWhole(options.overflow, message);

  /** L4 tool result text in characters. */
  const l4Chars = (messages: readonly Message[]): number =>
    l4Indexes(messages).reduce((sum, index) => sum + textChars(messages[index] as ToolResult), 0);

  function prepare(given: readonly Message[]): TurnClearResult {
    const messages = [...given];
    const indexes = l4Indexes(messages);
    const result = (ordinal: number): ToolResult => messages[indexes[ordinal]!] as ToolResult;
    // 1. Frozen placeholders, byte-identical on every round.
    for (const [ordinal, line] of cleared) {
      if (ordinal < indexes.length) messages[indexes[ordinal]!] = withText(result(ordinal), line);
    }
    // 2-3. Clear one more step only past the trigger and only when it reclaims enough.
    let newlyCleared = 0;
    const total = l4Chars(messages);
    const end = indexes.length - keepRecent;
    if (total > triggerChars && end > frontier) {
      const step: [number, string][] = [];
      let savings = 0;
      for (let ordinal = frontier; ordinal < end; ordinal += 1) {
        const chars = textChars(result(ordinal));
        if (chars < minResultChars) continue;
        const line = placeholder(result(ordinal), chars);
        step.push([ordinal, line]);
        savings += chars - line.length;
      }
      if (savings >= minSavingsChars) {
        frontier = end;
        for (const [ordinal, estimate] of step) {
          // The file is saved only once the step commits, so a step that reclaims too little writes nothing.
          const file = savedFile(result(ordinal));
          const line = file === undefined ? estimate : placeholder(result(ordinal), textChars(result(ordinal)), file);
          cleared.set(ordinal, line);
          messages[indexes[ordinal]!] = withText(result(ordinal), line);
        }
        newlyCleared = step.length;
      }
    }
    return { messages, totalL4Chars: newlyCleared === 0 ? total : l4Chars(messages), clearedCount: cleared.size, newlyCleared };
  }

  /** The placeholder lines in force, in result order: what the model is sent in place of the cleared results. */
  const clearedLines = (): string[] => [...cleared.entries()].sort(([a], [b]) => a - b).map(([, line]) => line);

  return { prepare, clearedLines, l4Chars };
}
