// The host-built question ask (s-ask-3): a question row is spoken by the host's own fixed line —
// the task asks, and the answer is on the phone — never by the model, so the options are never
// read out as a menu the voice could answer. Caller: `bun test`. No model, no voice, no network.

import { expect, test } from "bun:test";
import type { Notification } from "../types";
import { questionAskSource } from "./question-ask";

const question = (text: string): Notification => ({
  id: "n-1",
  taskId: "t-1",
  revision: 3,
  kind: "question",
  requestId: "req-1",
  text,
});

/** Everything the source says, in order. */
const lines = async (source: AsyncIterable<string> | undefined): Promise<string[]> => {
  const said: string[] = [];
  if (source === undefined) return said;
  for await (const line of source) said.push(line);
  return said;
};

test("a question is said by the host's own line, in the owner's language", async () => {
  const source = questionAskSource([question("Which database should I use?")], { language: () => "en" });
  expect(await lines(source)).toEqual([
    "The task asks: Which database should I use?. Answer on the phone.",
  ]);
});

test("the Chinese line names the question and the phone", async () => {
  const source = questionAskSource([question("用哪个数据库？")], { language: () => "zh" });
  expect(await lines(source)).toEqual(["任务在问：用哪个数据库？。在手机上回答。"]);
});

test("the options are never said: the line carries the question only", async () => {
  const source = questionAskSource([question("Which database should I use?")], { language: () => "en" });
  const said = (await lines(source)).join(" ");
  expect(said).not.toContain("SQLite");
  expect(said).not.toContain("DuckDB");
});

test("a batch that is not only questions is not the host's line", async () => {
  expect(questionAskSource([], { language: () => "en" })).toBeUndefined();
  expect(
    questionAskSource(
      [
        question("Which database should I use?"),
        { id: "n-2", taskId: "t-1", revision: 4, kind: "completed", text: "done" },
      ],
      { language: () => "en" },
    ),
  ).toBeUndefined();
});
