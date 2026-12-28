// Purpose: the hashline engine (k-hashline-1) tags lines deterministically, parses tag references, applies replace, delete, append and prepend edits together without drift while keeping line endings, and refuses a stale tag, a bad range or an overlap before changing anything, all without a model.
import { expect, test } from "bun:test";
import { applyHashlineEdits, computeLineHash, formatHashLines, formatLineTag, HashlineMismatchError, NIBBLE_ALPHABET, parseTag, type Anchor } from "./hashline";

const FILE = "alpha\nbeta\ngamma\ndelta\nepsilon\n";
const at = (text: string, line: number): Anchor => ({ line, hash: computeLineHash(line, text.split(/\r?\n/)[line - 1]!) });

test("a tag is two alphabet letters, the same for the same text, and ignores indentation", () => {
  const tag = computeLineHash(1, "const x = 1;");
  expect(tag).toMatch(new RegExp(`^[${NIBBLE_ALPHABET}]{2}$`));
  expect(computeLineHash(7, "const x = 1;")).toBe(tag);
  expect(computeLineHash(1, "    const   x = 1;\r")).toBe(tag);
  expect(formatLineTag(3, "abc")).toBe(`3#${computeLineHash(3, "abc")}`);
});

test("a line with no letter or digit mixes its line number in, so blank lines differ by place", () => {
  const tags = new Set(Array.from({ length: 40 }, (_, index) => computeLineHash(index + 1, "")));
  expect(tags.size).toBeGreaterThan(1);
  expect(computeLineHash(5, "}")).toBe(computeLineHash(5, "  }  "));
});

test("formatHashLines numbers from the start line and keeps the text, Chinese and URLs unchanged", () => {
  const text = "\u{4F60}\u{597D}\nhttps://example.com/a?b=1";
  expect(formatHashLines(text, 10)).toBe(`10#${computeLineHash(10, "\u{4F60}\u{597D}")}:\u{4F60}\u{597D}\n11#${computeLineHash(11, "https://example.com/a?b=1")}:https://example.com/a?b=1`);
});

test("parseTag accepts diff marks, spaces and copied text, and rejects malformed tags", () => {
  expect(parseTag("12#ZP")).toEqual({ line: 12, hash: "ZP" });
  expect(parseTag("  >>> 3 # KM:some text")).toEqual({ line: 3, hash: "KM" });
  expect(parseTag("+4#VT")).toEqual({ line: 4, hash: "VT" });
  for (const bad of ["12", "12#Z", "12#zp", "0#ZP", "12#AA", "#ZP", "x#ZP"]) expect(() => parseTag(bad)).toThrow(/invalid line reference/);
});

test("replace a line, a range, delete a range, and append and prepend with and without an anchor", () => {
  expect(applyHashlineEdits(FILE, [{ op: "replace", pos: at(FILE, 2), lines: ["BETA"] }]).content).toBe("alpha\nBETA\ngamma\ndelta\nepsilon\n");
  const range = applyHashlineEdits(FILE, [{ op: "replace", pos: at(FILE, 2), end: at(FILE, 4), lines: ["x", "y"] }]);
  expect(range).toEqual({ content: "alpha\nx\ny\nepsilon\n", firstChangedLine: 2, changedLines: 3 });
  expect(applyHashlineEdits(FILE, [{ op: "replace", pos: at(FILE, 2), end: at(FILE, 3), lines: [] }]).content).toBe("alpha\ndelta\nepsilon\n");
  expect(applyHashlineEdits(FILE, [{ op: "append", pos: at(FILE, 1), lines: ["a2"] }]).content).toBe("alpha\na2\nbeta\ngamma\ndelta\nepsilon\n");
  expect(applyHashlineEdits(FILE, [{ op: "prepend", pos: at(FILE, 5), lines: ["e0"] }]).content).toBe("alpha\nbeta\ngamma\ndelta\ne0\nepsilon\n");
  expect(applyHashlineEdits(FILE, [{ op: "append", lines: ["end"] }]).content).toBe(`${FILE}end\n`);
  expect(applyHashlineEdits(FILE, [{ op: "prepend", lines: ["start"] }]).content).toBe(`start\n${FILE}`);
  expect(applyHashlineEdits("", [{ op: "append", lines: ["first"] }]).content).toBe("first\n");
});

test("several edits apply against the original numbers without drift, in the order given at one line", () => {
  const result = applyHashlineEdits(FILE, [
    { op: "replace", pos: at(FILE, 1), lines: ["A1", "A2", "A3"] },
    { op: "replace", pos: at(FILE, 4), lines: ["D"] },
    { op: "append", pos: at(FILE, 4), lines: ["after-1"] },
    { op: "append", pos: at(FILE, 4), lines: ["after-2"] },
    { op: "prepend", pos: at(FILE, 4), lines: ["before"] },
  ]);
  expect(result.content).toBe("A1\nA2\nA3\nbeta\ngamma\nbefore\nD\nafter-1\nafter-2\nepsilon\n");
  expect(result.firstChangedLine).toBe(1);
});

test("CRLF line endings and a missing final newline are kept", () => {
  const crlf = "one\r\ntwo\r\nthree\r\n";
  expect(applyHashlineEdits(crlf, [{ op: "replace", pos: at(crlf, 2), lines: ["TWO"] }]).content).toBe("one\r\nTWO\r\nthree\r\n");
  const bare = "one\ntwo";
  expect(applyHashlineEdits(bare, [{ op: "append", pos: at(bare, 2), lines: ["three"] }]).content).toBe("one\ntwo\nthree");
});

test("overlapping ranges, an insert inside a range, a reversed range and a line past the end are refused", () => {
  expect(() => applyHashlineEdits(FILE, [
    { op: "replace", pos: at(FILE, 1), end: at(FILE, 3), lines: [] },
    { op: "replace", pos: at(FILE, 3), lines: ["x"] },
  ])).toThrow(/overlap/);
  expect(() => applyHashlineEdits(FILE, [
    { op: "replace", pos: at(FILE, 1), end: at(FILE, 3), lines: [] },
    { op: "append", pos: at(FILE, 2), lines: ["x"] },
  ])).toThrow(/overlap/);
  expect(() => applyHashlineEdits(FILE, [{ op: "replace", pos: at(FILE, 3), end: at(FILE, 2), lines: [] }])).toThrow(/before its start/);
  expect(() => applyHashlineEdits(FILE, [{ op: "replace", pos: { line: 9, hash: "ZP" }, lines: [] }])).toThrow(/past the end/);
});

test("a stale tag throws HashlineMismatchError with the current tags and changes nothing", () => {
  const stale = at(FILE, 3);
  const changed = FILE.replace("gamma", "GAMMA");
  let caught: unknown;
  try {
    applyHashlineEdits(changed, [{ op: "replace", pos: at(changed, 1), lines: ["x"] }, { op: "replace", pos: stale, lines: ["y"] }]);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(HashlineMismatchError);
  const error = caught as HashlineMismatchError;
  expect(error.mismatches).toEqual([{ line: 3, expected: stale.hash, actual: computeLineHash(3, "GAMMA") }]);
  expect(error.message).toContain(`>>> ${formatLineTag(3, "GAMMA")}:GAMMA`);
  expect(error.message).toContain(`    ${formatLineTag(1, "alpha")}:alpha`);
  expect(error.message).toContain("Nothing was changed.");
});
