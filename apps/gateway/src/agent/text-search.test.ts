// Purpose: tokenize segments a Chinese sentence into words and lowercases English.
import { expect, test } from "bun:test";
import { rankDocuments, tokenize } from "./text-search";

// Purpose: tokenize segments a Chinese sentence into words and lowercases English.
test("tokenize segments a Chinese sentence into words and lowercases English", () => {
  expect(tokenize("今天准备面试，Discuss Plans"))
    .toEqual(["今天", "准备", "面试", "discuss", "plan"]);
  expect(tokenize("the and !!!")).toEqual([]);
  expect(tokenize("openIssues 搜索" )).toEqual(["open", "issue", "搜索"]);
});

// Purpose: coverage precedes BM25 score, non-matches disappear, and equal ranks keep input order.
test("BM25 ranks coverage before score and never returns an unmatched document", () => {
  const documents = [
    { text: "alpha alpha alpha" },
    { text: "alpha beta extra words" },
    { text: "unrelated" },
    { text: "alpha" },
  ];
  expect(rankDocuments("alpha beta", documents, 4).map((document) => document.text))
    .toEqual(["alpha beta extra words", "alpha alpha alpha", "alpha"]);
  expect(rankDocuments("!!!", documents, 4)).toEqual([]);
  expect(rankDocuments("unknown", documents, 4)).toEqual([]);
  expect(rankDocuments("alpha", documents, 0)).toEqual([]);
  const equal = [{ text: "alpha", id: 2 }, { text: "alpha", id: 1 }];
  expect(rankDocuments("alpha", equal, 2)).toEqual(equal);
});
