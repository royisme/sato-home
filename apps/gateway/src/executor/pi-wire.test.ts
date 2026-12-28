// k-finding-1: `findingOf` reads the executor's report_finding notice word for word and nothing else
// (a progress report, plain text and an empty finding give undefined). No child and no model run.
// Caller: `bun test`.

import { expect, test } from "bun:test";
import { findingOf } from "./pi-wire";

test("findingOf returns the text of a finding notice and undefined for a progress report", () => {
  expect(findingOf(JSON.stringify({ homeagent: "finding", text: "The file is a different edition." }))).toBe("The file is a different edition.");
  expect(findingOf(JSON.stringify({ homeagent: "progress", stage: "downloading" }))).toBeUndefined();
  expect(findingOf(JSON.stringify({ homeagent: "finding", text: "" }))).toBeUndefined();
  expect(findingOf(JSON.stringify({ homeagent: "finding" }))).toBeUndefined();
  expect(findingOf("plain text")).toBeUndefined();
  expect(findingOf(undefined)).toBeUndefined();
});
