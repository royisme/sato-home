// The fixed lines of the phone (s-i18n-tg): every table entry is one language, the reach modules
// hold no "中文 English" literal outside the tables, and the command menu the phone shows is ASCII.
//
// The check on a line looks at its fixed words only: the arguments (a count, an id, a model id) are
// the caller's data and are never translated, so they are replaced by sentinels before the check.
// In a module's template literal, each `${...}` is left out the same way, and a string inside it
// is read on its own (d-rtnlist-2).
//
// Caller: `bun test`.

import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { COMMAND_MENU, HELP_COMMANDS, helpText } from "./telegram-commands";
import { CONTEXT_LINES } from "./telegram-context";
import { CARD_UI_LINES, MODEL_CONTROL_LINES, TURN_ERROR_LINES } from "./telegram-card-lines";
import { SELF_LINES } from "../../reach/self-lines";
import {
  APPROVAL_LINES,
  CARD_EXTRA_LINES,
  CARD_LINES,
  CHAT_LINES,
  COMMAND_LINES,
  DETAIL_LINES,
  LIFECYCLE_LINES,
  MODEL_LINES,
  REPAIR_LINES,
  SESSION_LINES,
  TASK_LINES,
  VOICE_LINES,
} from "./telegram-lines";
import { VERDICT_LINES } from "../../reach/verdict-lines";

/** A Han character: the sign of a Chinese line. */
const CJK = /[\u4e00-\u9fff]/;

/** A Latin word of three letters or more: the sign of an English line. */
const LATIN_WORD = /[A-Za-z]{3,}/;

/** The tables, one per area; each is a `{ zh, en }` record of the lines of that area. */
const TABLES: Record<string, Record<string, unknown>> = {
  commands: COMMAND_LINES,
  cards: CARD_LINES,
  cardExtra: CARD_EXTRA_LINES,
  cardUi: CARD_UI_LINES,
  modelControl: MODEL_CONTROL_LINES,
  turnError: TURN_ERROR_LINES,
  chat: CHAT_LINES,
  approval: APPROVAL_LINES,
  model: MODEL_LINES,
  tasks: TASK_LINES,
  session: SESSION_LINES,
  context: CONTEXT_LINES,
  detail: DETAIL_LINES,
  voice: VOICE_LINES,
  lifecycle: LIFECYCLE_LINES,
  repair: REPAIR_LINES,
  self: SELF_LINES,
  verdicts: VERDICT_LINES,
};

/** The files that hold the tables: their lines are checked as tables, not as module literals. */
const TABLE_FILES = new Set([
  "telegram-lines.ts",
  "telegram-context.ts",
  "telegram-card-lines.ts",
  "self-lines.ts",
  "worktree-lines.ts",
  "verdict-lines.ts",
]);

/** One table entry: a line, a function of the code's values, or a nested table (the card states). */
type Entry = string | ((...args: never[]) => string) | Record<string, string>;

/**
 * The fixed words of one entry. A function is rendered with sentinels, so the words around its
 * arguments are what is checked: an id or a model id is data, never a language.
 */
const fixedWords = (entry: Entry): string[] => {
  if (typeof entry === "string") return [entry];
  if (typeof entry === "function") {
    const args = Array.from({ length: entry.length }, (_unused, index) => `\u0000${index}\u0000`);
    const rendered = (entry as (...values: string[]) => string)(...args);
    return [rendered.replace(/\u0000\d+\u0000/g, "")];
  }
  return Object.values(entry).flatMap(fixedWords);
};

/** The string literals of a source file, with the comments left out. */
function literals(source: string): string[] {
  const found: string[] = [];
  let index = 0;
  while (index < source.length) {
    const char = source[index]!;
    if (char === "/" && source[index + 1] === "/") {
      const end = source.indexOf("\n", index);
      index = end === -1 ? source.length : end + 1;
      continue;
    }
    if (char === "/" && source[index + 1] === "*") {
      const end = source.indexOf("*/", index + 2);
      index = end === -1 ? source.length : end + 2;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      const quote = char;
      let value = "";
      index += 1;
      while (index < source.length && source[index] !== quote) {
        if (source[index] === "\\") {
          value += source[index]! + (source[index + 1] ?? "");
          index += 2;
          continue;
        }
        // A template's `${...}` is the caller's data, not words of the line: it is left out of the
        // literal, and the string literals inside it are read on their own (d-rtnlist-2).
        if (quote === "`" && source[index] === "$" && source[index + 1] === "{") {
          const start = index + 2;
          let depth = 1;
          index = start;
          while (index < source.length && depth > 0) {
            if (source[index] === "{") depth += 1;
            else if (source[index] === "}") depth -= 1;
            index += 1;
          }
          found.push(...literals(source.slice(start, index - 1)));
          continue;
        }
        value += source[index];
        index += 1;
      }
      index += 1;
      found.push(value);
      continue;
    }
    index += 1;
  }
  return found;
}

test("every fixed line is one language: no Chinese in English, no English word in Chinese", () => {
  const problems: string[] = [];
  for (const [area, table] of Object.entries(TABLES)) {
    for (const language of ["zh", "en"] as const) {
      for (const [key, entry] of Object.entries(table[language] as Record<string, Entry>)) {
        for (const words of fixedWords(entry)) {
          if (language === "en" && CJK.test(words)) problems.push(`${area}.${key} (en): ${words}`);
          if (language === "zh") {
            // These two Chinese labels intentionally name their protocol acronyms (d-sttpick-2).
            const translated = area === "model" && key === "sttLabel" ? words.replace(/（STT）$/, "")
              : area === "model" && key === "ttsLabel" ? words.replace(/（TTS）$/, "") : words;
            if (LATIN_WORD.test(translated)) problems.push(`${area}.${key} (zh): ${words}`);
          }
        }
      }
    }
  }
  expect(problems).toEqual([]);
});

test("the /help answer is one language: the command list and the footer", () => {
  for (const language of ["zh", "en"] as const) {
    for (const entry of HELP_COMMANDS[language]) {
      if (language === "en") expect(CJK.test(entry.description)).toBe(false);
      else expect(LATIN_WORD.test(entry.description)).toBe(false);
    }
  }
  expect(CJK.test(helpText("en"))).toBe(false);
  // The Chinese answer names the commands in Latin; nothing else in it is Latin.
  const zh = helpText("zh").replace(/\/[a-z]+/g, "");
  expect(LATIN_WORD.test(zh)).toBe(false);
});

test("no reach module holds a '中文 English' literal outside the tables", () => {
  const dir = import.meta.dir;
  const files = readdirSync(dir).filter(
    (name) => name.endsWith(".ts") && !name.endsWith(".test.ts") && !TABLE_FILES.has(name),
  );
  const problems: string[] = [];
  for (const name of files) {
    for (const literal of literals(readFileSync(join(dir, name), "utf8"))) {
      if (CJK.test(literal) && LATIN_WORD.test(literal)) problems.push(`${name}: ${literal.slice(0, 60)}`);
    }
  }
  expect(problems).toEqual([]);
});

test("a template's `${...}` is left out of its words, and a string inside it is read on its own", () => {
  // Purpose: prove the scanner reads a template's interpolation as data, so `每天 ${time}` is one language, while a fixed '中文 English' around it is still caught (d-rtnlist-2).
  expect(literals('const a = `每天 ${time}`;')).toEqual(["每天 "]);
  expect(literals('const b = `每${["周日", "周一"][day]} ${time}`;')).toEqual(["周日", "周一", "每 "]);
  expect(literals('const c = `中文 English ${x}`;')).toEqual(["中文 English "]);
});

test("the command menu is ASCII: the phone's own menu is English always", () => {
  const ascii = /^[\x20-\x7e]*$/;
  for (const entry of COMMAND_MENU) {
    expect(ascii.test(entry.command)).toBe(true);
    expect(ascii.test(entry.description)).toBe(true);
  }
});

test("both languages have every line of every table", () => {
  for (const [area, table] of Object.entries(TABLES)) {
    const zh = Object.keys(table.zh as Record<string, unknown>).sort();
    const en = Object.keys(table.en as Record<string, unknown>).sort();
    expect({ area, en }).toEqual({ area, en: zh });
  }
});
