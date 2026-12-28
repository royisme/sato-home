// Turns the seconds a cut speech segment played into the part of its text the owner heard, and
// measures this room's syllables per played second on the segments that played whole
// (d-heardpart-1). No I/O and no clock: `channels/voice/session.ts` reads a segment's finish from
// `media-output.ts` and passes its numbers here. Nothing here decides the agent's words; a test
// replaces nothing.

import { tokenize } from "@livekit/agents";

/**
 * The syllables per second LiveKit's transcript synchronizer assumes while a segment's audio is
 * incomplete, which is this voice's rate until one segment has played whole in the room
 * (`@livekit/agents` `dist/voice/transcription/synchronizer.js:12`).
 */
export const STANDARD_SPEECH_RATE = 3.83;

/** A Han, kana or Hangul character: one spoken syllable each. It must not match a Latin letter, a digit, a space or a punctuation mark. */
const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af\uff66-\uff9d]/;

/** A letter or a digit outside `CJK`, which builds one word. It must not match a space or a punctuation mark. */
const WORD = /[\p{L}\p{N}]/u;

/** A clause mark, where a cut may end. It must not match a letter, a digit or a space. */
const CLAUSE = /[。！？；，、：….!?;,:]|\r?\n/;

/** Syllables counted so far, and the seconds they took: their ratio is the measured rate. */
export type SpeechRate = { add(text: string, seconds: number): void; rate(): number };

/** Each Han, kana or Hangul character is one syllable, and each other word has one per part its hyphenation has. */
export function syllables(text: string): number {
  let count = 0;
  let word = "";
  const endWord = () => {
    if (word === "") return;
    count += tokenize.basic.hyphenateWord(word).length;
    word = "";
  };
  for (const ch of text) {
    if (CJK.test(ch)) {
      endWord();
      count += 1;
    } else if (WORD.test(ch)) {
      word += ch;
    } else {
      endWord();
    }
  }
  endWord();
  return count;
}

/**
 * The part of `text` that `played` seconds cover at `rate` syllables per second: the whole text when
 * the seconds cover it, else the longest prefix that ends at a clause mark within that many syllables,
 * so the cut never falls inside a word.
 */
export function heardPart(text: string, played: number, rate: number): string {
  if (played <= 0) return "";
  const k = Math.floor(played * rate);
  let count = 0;
  let word = "";
  let at = 0;
  let best = "";
  const endWord = () => {
    if (word === "") return;
    count += tokenize.basic.hyphenateWord(word).length;
    word = "";
  };
  for (const ch of text) {
    at += ch.length;
    if (CJK.test(ch)) {
      endWord();
      count += 1;
    } else if (WORD.test(ch)) {
      word += ch;
    } else {
      endWord();
      if (CLAUSE.test(ch) && count <= k) best = text.slice(0, at);
    }
  }
  endWord();
  return count <= k ? text : best;
}

/** Measures this voice's syllables per played second on the segments that played whole, falling back to `STANDARD_SPEECH_RATE`. */
export function createSpeechRate(): SpeechRate {
  let counted = 0;
  let seconds = 0;
  return {
    add(text, played) {
      if (played <= 0) return;
      counted += syllables(text);
      seconds += played;
    },
    rate: () => (counted > 0 && seconds > 0 ? counted / seconds : STANDARD_SPEECH_RATE),
  };
}
