// The mouth's marker (k-mouthroute-1, section 2a "The mouth and the brain"): the small model says by the first word of
// its reply whose words it answers, and the host removes that word before anything is spoken. A pure filter over the
// mouth's stream: it reads the marks and never the words, and holds back only text that can still become a mark.
//
// Caller: `controller/turn.ts`, after the tool-markup cut. No state outlives one turn.

/** What the mouth's marks say of a reply: `none` is a reply with no mark (or none yet), which counts as `fast`. */
export type Route = "silent" | "fast" | "brain" | "none";

const MARKS = ["silent", "fast", "brain"] as const;

/** A whole mark with the space and the emphasis before it. It must not match another bracket: `[笑]`, `[1]`, `[brainy]`. */
const MARK = /^(\s*)([*_`]*)\[\s*(silent|fast|brain)\s*\]/i;

/** The start of what may be a mark, up to the end of the text: the letters so far, then the space after them. */
const MARK_START = /^\s*[*_`]*(?:\[\s*([a-z]*)(\s*))?$/i;

/** Whether text that ends here can still become a mark. */
const canBecomeMark = (text: string): boolean => {
  const match = MARK_START.exec(text);
  if (match === null) return false;
  const letters = (match[1] ?? "").toLowerCase();
  return MARKS.some((mark) => ((match[2] ?? "") === "" ? mark.startsWith(letters) : mark === letters));
};

/**
 * `push` and `end` return the text to speak. The first mark sets the route; a later `[BRAIN]` sets it to `brain`, and
 * any other later mark changes nothing. Words after `[SILENT]` are dropped until a `[BRAIN]`. A reply that began with
 * words cannot become silent, because they are already spoken.
 */
export function mouthRoute(): { push(delta: string): string; end(): string; route(): Route } {
  let route: Route = "none";
  /** Text that can still become a mark. */
  let held = "";
  /** Right after a mark: how many emphasis characters may still close it; undefined elsewhere. */
  let closing: number | undefined;
  /** The space before a mark inside the words, spoken only when more words follow. */
  let gap = "";
  let spoke = false;

  const speak = (text: string): string => {
    if (text === "" || route === "silent") return "";
    const words = gap + text;
    gap = "";
    spoke = true;
    return words;
  };

  /** Takes the emphasis that closes a mark and the space after it off the held text. */
  const closeMark = (): void => {
    while (closing !== undefined && held !== "") {
      if (closing > 0 && /^[*_`]/.test(held)) {
        held = held.slice(1);
        closing -= 1;
        continue;
      }
      closing = 0;
      if (!/^\s/.test(held)) {
        closing = undefined;
        return;
      }
      held = held.slice(1);
    }
  };

  const push = (delta: string): string => {
    held += delta;
    closeMark();
    let words = "";
    for (let at = 0; at < held.length; ) {
      const rest = held.slice(at);
      const mark = MARK.exec(rest);
      if (mark !== null) {
        words += speak(held.slice(0, at));
        if (spoke) gap ||= mark[1]!;
        const named = mark[3]!.toLowerCase();
        if (named === "brain") route = "brain";
        else if (route === "none" && named === "fast") route = "fast";
        else if (route === "none" && !spoke) route = "silent";
        held = rest.slice(mark[0].length);
        closing = mark[2]!.length;
        closeMark();
        at = 0;
        continue;
      }
      if (canBecomeMark(rest)) {
        words += speak(held.slice(0, at));
        held = rest;
        return words;
      }
      at += 1;
    }
    words += speak(held);
    held = "";
    return words;
  };

  return {
    push,
    end: () => {
      const words = speak(held);
      held = "";
      return words;
    },
    route: () => route,
  };
}
