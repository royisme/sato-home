// Qwen2 byte-level BPE tokenizer and LiveKit's turn-detector chat text for `text-eou.ts`
// (livekit/turn-detector v0.4.1-intl). It reads the model's own `tokenizer.json` and gives the same ids as
// the Hugging Face tokenizer for the text LiveKit's plugin feeds the model (`_normalize_text`,
// `_format_chat_ctx` in livekit-plugins-turn-detector).
//
// Callers: `channels/voice/text-eou.ts` and its test, which passes the snapshot's tokenizer path.

import { readFileSync } from "node:fs";

/** One chat turn as the turn detector sees it. */
export type EouTurn = { role: "user" | "assistant"; content: string };

export type Qwen2Tokenizer = { encode(text: string): number[] };

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

/** GPT-2's byte-to-character table: every byte maps to one printable vocab character. */
const BYTE_CHARS = (() => {
  const printable = new Set([...range(33, 126), ...range(161, 172), ...range(174, 255)]);
  let shifted = 0;
  return range(0, 255).map((b) => String.fromCharCode(printable.has(b) ? b : 256 + shifted++));
})();

/** Qwen2's pre-tokenizer split (`tokenizer.json` `pre_tokenizer`), `(?i:...)` spelled out; it must not join a letter run with a digit or two digits together. */
const PRE_TOKENIZE = /'[sS]|'[tT]|'[rR][eE]|'[vV][eE]|'[mM]|'[lL][lL]|'[dD]|[^\r\n\p{L}\p{N}]?\p{L}+|\p{N}| ?[^\s\p{L}\p{N}]+[\r\n]*|\s*[\r\n]+|\s+(?!\S)|\s+/gu;

/** Punctuation LiveKit's `_normalize_text` removes; it must not match `'` or `-`, which it keeps. */
const DROPPED_PUNCTUATION = /(?!['-])\p{P}/gu;

const IM_END = "<|im_end|>";

type TokenizerJson = {
  model: { vocab: Record<string, number>; merges: (string | [string, string])[] };
  added_tokens: { id: number; content: string }[];
};

/** Load the byte-level BPE of a Qwen2 `tokenizer.json`; added tokens such as `<|im_start|>` encode as one id. */
export function loadQwen2Tokenizer(path: string): Qwen2Tokenizer {
  // boundary: the model snapshot's tokenizer.json, read once at load
  const json = JSON.parse(readFileSync(path, "utf8")) as TokenizerJson;
  const vocab = new Map(Object.entries(json.model.vocab));
  const ranks = new Map(json.model.merges.map((m, i) => [typeof m === "string" ? m : m.join(" "), i]));
  const added = new Map(json.added_tokens.map((t) => [t.content, t.id]));
  const special = new RegExp(`(${[...added.keys()].map((t) => t.replace(/[|\\{}()[\]^$+*?.]/g, "\\$&")).join("|")})`);
  const encoder = new TextEncoder();
  const cache = new Map<string, number[]>();

  const bpe = (piece: string): number[] => {
    const hit = cache.get(piece);
    if (hit) return hit;
    const parts = [...encoder.encode(piece)].map((b) => BYTE_CHARS[b]);
    for (;;) {
      // Merge the lowest-ranked pair, leftmost first, until no pair has a rank.
      const best = parts.slice(1).reduce<{ at: number; rank: number }>((acc, right, i) => {
        const rank = ranks.get(`${parts[i]} ${right}`);
        return rank !== undefined && rank < acc.rank ? { at: i, rank } : acc;
      }, { at: -1, rank: Infinity });
      if (best.at < 0) break;
      parts.splice(best.at, 2, parts[best.at] + parts[best.at + 1]);
    }
    const ids = parts.flatMap((p) => vocab.get(p) ?? []);
    cache.set(piece, ids);
    return ids;
  };

  return {
    encode: (text) =>
      text.split(special).flatMap((segment) => {
        const id = added.get(segment);
        if (id !== undefined) return [id];
        return (segment.normalize("NFC").match(PRE_TOKENIZE) ?? []).flatMap(bpe);
      }),
  };
}

/** LiveKit's `_normalize_text`: lowercase, NFKC, drop punctuation but `'` and `-`, collapse whitespace. */
export function normalizeTurnText(text: string): string {
  return text.toLowerCase().normalize("NFKC").replace(DROPPED_PUNCTUATION, "").replace(/\s+/g, " ").trim();
}

/** LiveKit's `_format_chat_ctx`: the last `maxTurns` turns, same-role turns joined, Qwen2 chat text without the final `<|im_end|>`. */
export function formatTurnsForEou(turns: EouTurn[], maxTurns = 6): string {
  const merged = turns.slice(-maxTurns).filter((t) => t.content !== "").reduce<EouTurn[]>((acc, turn) => {
    const content = normalizeTurnText(turn.content);
    const last = acc.at(-1);
    if (last?.role === turn.role) {
      last.content += ` ${content}`;
      return acc;
    }
    return [...acc, { role: turn.role, content }];
  }, []);
  const text = merged.map((t) => `<|im_start|>${t.role}\n${t.content}${IM_END}\n`).join("");
  const end = text.lastIndexOf(IM_END);
  return end < 0 ? text : text.slice(0, end);
}
