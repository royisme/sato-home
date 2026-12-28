// The text of a fixed line that carries something the executor produced (s-sbx-2): the path of a
// write grant. That path is data, never text — it came out of a tool call or an error message, so
// it may hold anything. Before it is shown or spoken it loses its control characters (a line break
// in a path would end the line early) and it is cut, so a long path cannot push the rest of the
// sentence out of the card.
// Callers: agent/approvals.ts (the ask), agent/run-task.ts (the refusal).

/** The longest path a fixed line shows; a longer one is cut, its last character an ellipsis. */
export const MAX_PATH_CHARS = 120;

/** The path as a fixed line may show it: one line, no control characters, cut. */
export const safePath = (path: string): string => {
  const clean = path
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return clean.length > MAX_PATH_CHARS ? `${clean.slice(0, MAX_PATH_CHARS - 1)}…` : clean;
};
