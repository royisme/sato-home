// The host's own plain-speech guard (k-voice-1): text that reaches a speech engine has no markdown,
// list marker, symbol mark or URL, whatever the model wrote. Rules after Hermes
// `tools/tts_text_normalize.py` (markdown only; no symbol or identifier steps). Line ends become
// sentence marks so a reply's lines are spoken with a pause. Deterministic, no model. Callers: `voice/cascade-provider.ts` (one sentence, and links in the streaming buffer)
// and `channels/telegram/telegram-voice-reply.ts`.

// A link target may hold one level of parentheses.
const TARGET = String.raw`\((?:[^()]|\([^)]*\))*\)`;
const IMAGE = new RegExp(String.raw`!\[([^\]]*)\]${TARGET}`, "g");
const LINK = new RegExp(String.raw`\[([^\]]+)\]${TARGET}`, "g");
// A URL is ASCII URL characters only: Chinese text or full-width punctuation right after it is speech.
const URL_CHARS = String.raw`[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]`;
const BARE_URL = new RegExp(String.raw`https?:\/\/${URL_CHARS}+`, "g");
/** A URL still arriving, or a link or image whose target is not closed yet, at the end of the text. */
const UNFINISHED = new RegExp(String.raw`https?:\/\/${URL_CHARS}*$|!?\[[^\]]*\]\([^)]*$`);

/** Images and links keep their label, bare URLs go; the one step shared with the streaming buffer. */
export function withoutLinks(text: string): string {
  return text.replace(IMAGE, "$1").replace(LINK, "$1").replace(BARE_URL, "");
}

/** Where an unfinished link or URL starts, or the text length when everything is complete. */
export function unfinishedAt(text: string): number {
  return UNFINISHED.exec(text)?.index ?? text.length;
}

// An italic mark is `*` or `_` with a non-space inside the opening and the closing one. A `*`
// between two digits and a `_` between two ASCII letters or digits are never marks.
const STAR = String.raw`(?:(?<!\d)\*|\*(?!\d))`;
const UNDERSCORE = String.raw`(?:(?<![A-Za-z0-9])_|_(?![A-Za-z0-9]))`;
const italic = (mark: string, not: string) => new RegExp(String.raw`${mark}(?=\S)([^${not}]+?)(?<=\S)${mark}`, "g");
const ITALIC_STAR = italic(STAR, "*");
const ITALIC_UNDERSCORE = italic(UNDERSCORE, "_");

const SENTENCE_END = /[。！？!?….]$/;
const OPEN_END = /[：:；;，,、]$/;
const LAST_WORD_CHAR = /[\p{L}\p{N}](?=[^\p{L}\p{N}]*$)/u;
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/** With more than one non-blank line, every line ends in a sentence mark so the voice pauses between lines. */
function endLines(text: string): string {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== "");
  if (lines.length < 2) return text;
  return lines
    .map((line) => {
      if (SENTENCE_END.test(line)) return line;
      const body = OPEN_END.test(line) ? line.slice(0, -1) : line;
      return body + (CJK.test(LAST_WORD_CHAR.exec(line)?.[0] ?? "") ? "。" : ".");
    })
    .join("\n");
}

export function speakable(text: string): string {
  const stripped = withoutLinks(text.replace(/```[\s\S]*?```/g, " "))
    .replace(/^[ \t]*[-*_]{3,}[ \t]*$/gm, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*(.+?)\*\*/gs, "$1")
    .replace(/__(.+?)__/gs, "$1")
    .replace(/~~(.+?)~~/gs, "$1")
    .replace(/\*\*|__|~~|`/g, "")
    .replace(ITALIC_STAR, "$1")
    .replace(ITALIC_UNDERSCORE, "$1")
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/gm, "$1")
    .replace(/^[ \t]*>[ \t]?/gm, "")
    .replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/gm, "")
    .replace(/\|/g, " ");
  const plain = endLines(stripped).replace(/\s+/g, " ").trim();
  return /[\p{L}\p{N}]/u.test(plain) ? plain : "";
}

/** Sentence end marks; must not split on ellipses (`…` or `...`), which Eleven v4 uses for in-sentence pauses. */
const STREAM_SENTENCE_END = /[。！？!?]+|(?<!\.)\.(?!\.)(?=\s|$)/g;

/** Split text into finished sentences and the part still arriving; TTS fallbacks read one sentence per call. */
export function splitSentences(text: string): { complete: string[]; rest: string } {
  const complete: string[] = [];
  STREAM_SENTENCE_END.lastIndex = 0;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = STREAM_SENTENCE_END.exec(text)) !== null) {
    const end = match.index + match[0].length;
    complete.push(text.slice(last, end));
    last = end;
  }
  return { complete, rest: text.slice(last) };
}
