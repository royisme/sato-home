// The denied write in the executor's own output (s-sbx-2): the operating system says "Operation not
// permitted" (or "Permission denied") and names the path it closed. The gateway reads that text
// and asks the owner for the one path, instead of leaving the task stuck on a call the sandbox
// will never allow. Only the text is read: the path is data, never an instruction.
// Caller: executor/pi.ts.

/** The words the operating system leaves when it closed a write. */
const DENIED = /operation not permitted|permission denied/i;

/**
 * A path in a line of output: an absolute one, or one under the home or the current directory.
 * The token stops at the shell's own punctuation, so `bash: line 1: /p: Operation not permitted`
 * names `/p` and not `/p:`.
 */
const PATH_TOKEN = /(?:^|[\s'"`(\[])((?:~|\.{1,2})?\/[^\s'"`:,;)\]}]+)/g;

/**
 * The path a denied write names, or undefined when the text is not a denied write. The last path
 * of the last line that carries the reason wins: the reason ends the line, so the path is the
 * token right before it.
 */
export const deniedWritePath = (text: string): string | undefined => {
  let found: string | undefined;
  for (const line of text.split("\n")) {
    if (!DENIED.test(line)) continue;
    for (const match of line.matchAll(PATH_TOKEN)) {
      const candidate = match[1];
      if (candidate !== undefined) found = candidate;
    }
  }
  return found;
};
