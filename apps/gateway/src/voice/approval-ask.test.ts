// Proves the spoken approval ask is the exact zh or en line for one pending request and nothing for other batches.
import { expect, test } from "bun:test";
import type { PendingRequest } from "../agent/tools";
import type { Notification } from "../types";
import { approvalAskSource } from "./approval-ask";

const notification = (over: Partial<Notification> = {}): Notification => ({
  id: "n-1",
  taskId: "t-1",
  revision: 2,
  kind: "approval_needed",
  requestId: "req-1",
  text: "task t-1 needs approval",
  ...over,
});

const completed: Notification = {
  id: "n-2",
  taskId: "t-1",
  revision: 3,
  kind: "completed",
  text: "task t-1 finished",
};

const request = (over: Partial<PendingRequest> = {}): PendingRequest => ({
  requestId: "req-1",
  taskId: "t-1",
  summary: "bun test",
  prompt: "Task t-1 needs your approval for Bash with {}. Allow or deny?",
  risk: "normal",
  ...over,
});

const collect = async (source: AsyncIterable<string>): Promise<string[]> => {
  const lines: string[] = [];
  for await (const line of source) lines.push(line);
  return lines;
};

test("one pending normal request in Chinese yields exactly the zh ask line", async () => {
  const source = approvalAskSource([notification()], {
    requests: () => [request()],
    language: () => "zh",
  });
  expect(source).toBeDefined();
  expect(await collect(source!)).toEqual([`需要你批准：bun test。说「可以」或「不行」。`]);
});

test("a high-risk request in English yields the en high line", async () => {
  const source = approvalAskSource([notification()], {
    requests: () => [request({ risk: "high" })],
    language: () => "en",
  });
  expect(await collect(source!)).toEqual([
    `High-risk action needs your approval: bun test. Say yes, and I will ask once more.`,
  ]);
});

test("a batch that is not only approval asks returns undefined", () => {
  const deps = { requests: () => [request()], language: () => "zh" as const };
  expect(approvalAskSource([notification(), completed], deps)).toBeUndefined();
  expect(approvalAskSource([], deps)).toBeUndefined();
});

test("a requestId missing from requests() yields nothing", async () => {
  const source = approvalAskSource([notification()], { requests: () => [], language: () => "zh" });
  expect(await collect(source!)).toEqual([]);
});
