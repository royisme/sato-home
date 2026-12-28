// Splits outbound text into Discord-sized messages: every chunk fits Discord's 2000 UTF-16 code
// unit cap, no chunk ends inside a surrogate pair, and a fenced code block cut in two is closed at
// the end of one chunk and reopened with its language at the start of the next.

/** Discord's message content cap, counted in UTF-16 code units (JavaScript string length). */
export const DISCORD_MESSAGE_CAP = 2000;

const FENCE = "```";
const CLOSE = `\n${FENCE}`;
/** The smallest limit that leaves room for a reopened fence, its closing line and some text. */
const MIN_LIMIT = 32;

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;

/**
 * The fence state after `text`, given the state before it: `undefined` outside a fence, else the
 * open fence's language ("" when it has none). A line that starts with three backticks toggles it.
 */
function fenceAfter(text: string, open: string | undefined): string | undefined {
  let state = open;
  for (const line of text.split("\n")) {
    const trimmed = line.trimStart();
    if (!trimmed.startsWith(FENCE)) continue;
    state = state === undefined ? (trimmed.slice(FENCE.length).trim().split(/\s+/)[0] ?? "") : undefined;
  }
  return state;
}

/**
 * Where to cut `rest` so the head has at most `room` code units: after the last paragraph break,
 * else the last newline, else the last space (each only when it keeps at least half the room), else
 * a hard cut that steps back off a high surrogate.
 */
function cutPoint(rest: string, room: number): number {
  const half = Math.floor(room / 2);
  const window = rest.slice(0, room);
  for (const sep of ["\n\n", "\n", " "]) {
    const at = window.lastIndexOf(sep);
    if (at >= 0 && at + sep.length >= half) return at + sep.length;
  }
  let cut = room;
  if (isHighSurrogate(rest.charCodeAt(cut - 1))) cut -= 1;
  return Math.max(cut, 1);
}

/** Split `text` into chunks of at most `limit` UTF-16 code units each; empty text gives none. */
export function chunkDiscordMessage(text: string, limit: number = DISCORD_MESSAGE_CAP): string[] {
  if (!Number.isInteger(limit) || limit < MIN_LIMIT) throw new RangeError(`limit must be an integer >= ${MIN_LIMIT}`);
  if (text.length <= limit) return text.length > 0 ? [text] : [];
  const chunks: string[] = [];
  let rest = text;
  let open: string | undefined;
  while (rest.length > 0) {
    // A language too long to repeat within the limit is dropped from the reopened fence.
    let lang = open;
    if (lang !== undefined && FENCE.length + lang.length + 1 + CLOSE.length >= limit / 2) lang = "";
    const prefix = lang === undefined ? "" : `${FENCE}${lang}\n`;
    if (prefix.length + rest.length <= limit) {
      chunks.push(prefix + rest);
      break;
    }
    const cut = cutPoint(rest, limit - prefix.length - CLOSE.length);
    const body = rest.slice(0, cut);
    rest = rest.slice(cut);
    open = fenceAfter(body, open);
    if (open !== undefined) {
      chunks.push(`${prefix}${body.endsWith("\n") ? body.slice(0, -1) : body}${CLOSE}`);
      continue;
    }
    const piece = (prefix + body).trimEnd();
    if (piece.length > 0) chunks.push(piece);
    rest = rest.replace(/^\n+/, "");
  }
  return chunks;
}
