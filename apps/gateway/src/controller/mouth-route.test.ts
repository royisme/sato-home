// Purpose: the marker filter says the same route and the same words whether the text comes whole or one character at a time, and changes no other bracket (k-mouthroute-1).
import { expect, test } from "bun:test";
import { mouthRoute, type Route } from "./mouth-route";

/** The words and the route of a reply given in these pieces. */
const read = (pieces: string[]): [Route, string] => {
  const filter = mouthRoute();
  const words = pieces.map((piece) => filter.push(piece)).join("") + filter.end();
  return [filter.route(), words];
};

const CASES: [reply: string, route: Route, words: string][] = [
  ["[SILENT]", "silent", ""],
  ["[FAST] 我在。", "fast", "我在。"],
  ["[BRAIN] 好，我看看。", "brain", "好，我看看。"],
  ["[ brain ] 好，我看看。", "brain", "好，我看看。"],
  ["[Brain]好", "brain", "好"],
  ["**[BRAIN]** 好", "brain", "好"],
  ["`[FAST]` 好", "fast", "好"],
  ["_[brain]_好", "brain", "好"],
  ["\n[FAST]\n好", "fast", "好"],
  // Emphasis of the words themselves is not the mark's.
  ["[FAST] **好**的", "fast", "**好**的"],
  ["[SILENT] [BRAIN] 好，我看看", "brain", "好，我看看"],
  ["[SILENT] 好", "silent", ""],
  ["[SILENT] [FAST] 好", "silent", ""],
  ["[FAST] 好 [BRAIN]", "brain", "好"],
  ["[FAST] 好。 [BRAIN] 我去查。", "brain", "好。 我去查。"],
  ["[BRAIN] 好 [FAST] 的", "brain", "好 的"],
  ["[FAST] 好 [SILENT]", "fast", "好"],
  ["你好 [SILENT]", "none", "你好"],
  ["好 [BRAIN]", "brain", "好"],
  ["没有记号。\n第二行 ", "none", "没有记号。\n第二行 "],
  ["[笑] 好", "none", "[笑] 好"],
  ["[语气 温柔]你好", "none", "[语气 温柔]你好"],
  ["[FAST] [笑] 好", "fast", "[笑] 好"],
  ["[1]", "none", "[1]"],
  ["[brainy] ok", "none", "[brainy] ok"],
  ["见 [bra", "none", "见 [bra"],
  ["2 * 3 = 6", "none", "2 * 3 = 6"],
  ["", "none", ""],
];

for (const [reply, route, words] of CASES) {
  test(`${JSON.stringify(reply)} is ${route} and speaks ${JSON.stringify(words)}, whole and one character at a time`, () => {
    expect(read([reply])).toEqual([route, words]);
    expect(read([...reply])).toEqual([route, words]);
  });
}

test("the words are held back only while they can still become a mark, and the route is known at its closing bracket", () => {
  const filter = mouthRoute();
  expect(filter.push("[")).toBe("");
  expect(filter.push("语")).toBe("[语");
  expect(filter.push("气]你好")).toBe("气]你好");
  expect(filter.route()).toBe("none");
  const marked = mouthRoute();
  expect([marked.push("[BRAI"), marked.route()]).toEqual(["", "none"]);
  expect([marked.push("N]"), marked.route()]).toEqual(["", "brain"]);
  expect(marked.push(" 好")).toBe("好");
});
