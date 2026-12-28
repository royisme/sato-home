import type { Word } from "./shell-split";

const PLAIN = /^[A-Za-z0-9_./@:=+,%-]*$/;
const QUOTED = /^[A-Za-z0-9_./@:=+, %\-]*$/;
const PATTERN = /^[A-Za-z0-9_./@:=+, %\-|();&<>$*?\[\]]*$/;

/** Only literal single-quoted fragments of grep/rg get the regex exception. */
export const cleanWord = (word: Word, pattern: boolean): boolean =>
  !word.escaped && word.text.length > 0 && word.parts.every((part) => {
    const allowed = part.quote === "none" ? PLAIN : pattern && part.quote === "single" ? PATTERN : QUOTED;
    return allowed.test(part.text);
  });
