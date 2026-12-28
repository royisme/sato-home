// This deliberately reads a small shell subset. Unsupported syntax asks; parsed commands before
// it remain available for write denials. Quoting stays on each fragment, not on the whole word.
export type Part = { text: string; quote: "none" | "single" | "double" };
export type Word = { text: string; parts: Part[]; escaped: boolean };
export type Redirect = { fd: string; op: string; target: Word; raw: string };
export type Segment = { words: Word[]; redirects: Redirect[]; unreadable: boolean; unsafe: boolean };

const UNREADABLE = Symbol("unreadable");
const emptyWord = (): Word => ({ text: "", parts: [], escaped: false });

export function splitShell(command: string): Segment[] {
  const segments: Segment[] = [];
  let words: Word[] = [];
  let redirects: Redirect[] = [];
  let word = emptyWord();
  let started = false;
  let unsafe = false;
  let pending: { fd: string; op: string; start: number } | undefined;
  let index = 0;

  const append = (text: string, quote: Part["quote"] = "none") => {
    word.text += text;
    const last = word.parts.at(-1);
    if (last?.quote === quote) last.text += text;
    else word.parts.push({ text, quote });
    started = true;
  };
  const takeWord = () => {
    const taken = word;
    word = emptyWord();
    started = false;
    return taken;
  };
  const flush = () => {
    if (pending) {
      if (!started) throw UNREADABLE;
      redirects.push({ ...pending, target: takeWord(), raw: command.slice(pending.start, index) });
      pending = undefined;
    } else if (started) words.push(takeWord());
  };
  const endSegment = (unreadable = false) => {
    if (!unreadable) flush();
    if (words.length || redirects.length || unreadable || unsafe) {
      segments.push({ words, redirects, unreadable, unsafe });
    }
    words = [];
    redirects = [];
    unsafe = false;
  };
  const redirect = (op: string) => {
    // Finish an attached target before reading the next redirection.
    if (pending) flush();
    let fd = "";
    let start = index;
    if (started && !word.escaped && word.parts.every((part) => part.quote === "none") && /^\d+$/.test(word.text)) {
      fd = takeWord().text;
      start -= fd.length;
    } else flush();
    pending = { fd, op, start };
    index += op.length;
  };

  try {
    while (index < command.length) {
      const char = command[index];
      if (char === " " || char === "\t" || char === "\r") {
        if (char !== " ") unsafe = true;
        if (!pending || started) flush();
        index += 1;
      } else if (char === "\n" || char === ";" || char === "|" || command.slice(index, index + 2) === "&&") {
        endSegment();
        index += command.slice(index, index + 2) === "&&" || command.slice(index, index + 2) === "||" ? 2 : 1;
      } else if (char === "<" || char === ">" || command.slice(index, index + 2) === "&>") {
        if (command[index + 1] === "<") throw UNREADABLE;
        const pair = command.slice(index, index + 2);
        redirect([">>", ">&", "&>", ">|", "<>"].includes(pair) ? pair : char);
      } else if (char === "#" && !started) {
        unsafe = true;
        while (index < command.length && command[index] !== "\n") index += 1;
      } else if (char === "'" || char === '"') {
        const quote = char === "'" ? "single" : "double";
        index += 1;
        append("", quote);
        while (index < command.length && command[index] !== char) {
          const next = command[index];
          if (quote === "double" && (next === "$" || next === "`")) throw UNREADABLE;
          if (quote === "double" && next === "\\") {
            word.escaped = true;
            index += 1;
            if (index >= command.length) throw UNREADABLE;
          }
          append(command[index], quote);
          index += 1;
        }
        if (index >= command.length) throw UNREADABLE;
        index += 1;
      } else if (char === "\\") {
        // Decode only for the pre-existing write-denial check. Escapes can never pass the gate.
        word.escaped = true;
        index += 1;
        if (index >= command.length) throw UNREADABLE;
        append(command[index]);
        index += 1;
      } else if ("$`&(){}".includes(char)) {
        throw UNREADABLE;
      } else {
        append(char);
        index += 1;
      }
    }
    endSegment();
  } catch (error) {
    if (error !== UNREADABLE) throw error;
    endSegment(true);
  }
  return segments;
}
