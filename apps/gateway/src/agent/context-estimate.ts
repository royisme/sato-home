// The size estimate of a model context: how many tokens a list of messages is worth.
//
// Called by `conversation.ts` (the rotation decides on it, and it re-exports `estimateTokens` for
// every other importer). It calls nothing; a test replaces nothing here.

/** Characters of one model message: text by its text, any other block by its JSON (errs high). */
const messageChars = (message: { content?: unknown }): number => {
  const content = message.content;
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return 0;
  let chars = 0;
  for (const block of content as { text?: unknown; thinking?: unknown }[]) {
    if (typeof block?.text === "string") chars += block.text.length;
    else if (typeof block?.thinking === "string") chars += block.thinking.length;
    else chars += block === undefined ? 0 : JSON.stringify(block).length;
  }
  return chars;
};

/**
 * Estimated request size of a context: its characters / 2 (Chinese-safe, errs high). Pi Durable
 * publishes no token count for a `ContextView`, so this is the estimate rotation decides on.
 */
export const estimateTokens = (messages: readonly { content?: unknown }[]): number =>
  Math.round(messages.reduce((total, message) => total + messageChars(message), 0) / 2);
