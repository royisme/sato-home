// Purpose: proves that a cut speech segment's played seconds become the part of its text the owner
// heard, back to a clause end, and that this room's speaking rate is measured on whole segments
// (d-heardpart-1), without a model, a network or a clock.

import { describe, expect, test } from "bun:test";
import { createSpeechRate, heardPart, STANDARD_SPEECH_RATE, syllables } from "./heard-part";

describe("syllables", () => {
  test("counts each Han character as one syllable and each other word by its hyphenation", () => {
    // Purpose: the count the played seconds are turned into, on the two scripts this room speaks.
    expect(syllables("第一句。")).toBe(3);
    expect(syllables("Hello there.")).toBe(3);
  });
});

describe("heardPart", () => {
  test("returns the longest clause-ended prefix inside the played syllables", () => {
    // Purpose: a cut mid-segment records the clauses that played, not the whole text and not nothing.
    expect(heardPart("第一句。第二句。第三句。第四句。", 2, 3)).toBe("第一句。第二句。");
    expect(heardPart("一二三四五。六七八九十。甲乙丙丁戊。", 2, STANDARD_SPEECH_RATE)).toBe("一二三四五。");
    expect(heardPart("Hello there. How are you today?", 1.5, 2)).toBe("Hello there.");
  });

  test("gives nothing when the cut is inside the first clause and the whole text when the seconds cover it", () => {
    // Purpose: the dangerous directions both ways — no seconds, too few syllables for one clause, and
    // more seconds than the text needs.
    expect(heardPart("第一句。第二句。", 0, 3)).toBe("");
    expect(heardPart("第一句。第二句。", 0.5, 3)).toBe("");
    expect(heardPart("第一句。", 10, 3)).toBe("第一句。");
  });
});

describe("createSpeechRate", () => {
  test("measures this voice on the segments that played whole, else the standard rate", () => {
    // Purpose: the measured rate replaces LiveKit's 3.83 only once a whole segment is known, and an
    // add of no seconds never moves it.
    const rate = createSpeechRate();
    expect(rate.rate()).toBe(STANDARD_SPEECH_RATE);
    rate.add("第一句。第二句。", 1.5);
    rate.add("第三句。", 1);
    expect(rate.rate()).toBe(3.6);
    rate.add("第四句。", 0);
    expect(rate.rate()).toBe(3.6);
  });
});
