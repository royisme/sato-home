// Proves the phrase table classifies a spoken final answer as allow, deny or neither.
import { expect, test } from "bun:test";
import { config } from "../config";
import { classifyAnswer } from "./approval-phrases";

test("the owner's phrase table classifies final answers", () => {
  const cases: [string, "allow" | "deny" | "none"][] = [
    // allow: the owner's words, punctuation stripped, and whole-phrase repetition.
    ["可以", "allow"],
    ["好", "allow"],
    ["好的。", "allow"],
    ["可以可以", "allow"],
    ["好好好", "allow"],
    ["OK", "allow"],
    ["Ok.", "allow"],
    ["go ahead", "allow"],
    ["Yes!", "allow"],
    ["确认", "allow"],
    // deny: Han phrases anywhere in the answer, Latin phrases as whole words.
    ["不行", "deny"],
    ["不可以", "deny"],
    ["不要", "deny"],
    ["No", "deny"],
    ["No, stop", "deny"],
    ["ok 不行", "deny"],
    ["可以，不行", "deny"],
    ["取消", "deny"],
    ["算了", "deny"],
    ["don't", "deny"],
    ["Don't.", "deny"],
    // none: questions are not answers, STT damage is not an answer, sentences are not answers.
    ["可以吗", "none"],
    ["可以吗？", "none"],
    ["ok?", "none"],
    ["不行吗", "none"],
    ["要", "none"], // STT damage of 不要.
    ["可以但是先跑测试", "none"], // 8 Han characters.
    ["yes do it now please", "none"], // 5 Latin words.
    ["嗯", "none"],
    ["", "none"],
    ["今天天气不错", "none"],
  ];
  for (const [text, expected] of cases) {
    expect(classifyAnswer(text, config.voice.approval)).toBe(expected);
  }
});

test("no problem denies: the whole word no is a deny word", () => {
  // Deny wins; the owner says 可以 or ok instead.
  expect(classifyAnswer("no problem", config.voice.approval)).toBe("deny");
});
