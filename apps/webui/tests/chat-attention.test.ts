// Verifies attention ordering (approvals -> questions -> needs_attention tasks), that a request of a listed room leaves the waiting group, room scoping and waiting counts.
import { describe, expect, it } from "vitest";
import type { Attention } from "../src/api";
import { forRoom, waitingCount, waitingItems } from "../src/attention";

const sample: Attention = {
  requests: [
    {
      id: "q1",
      task: "t1",
      conv: "c1",
      kind: "question",
      summary: "Which branch?",
      revision: 1,
      digest: "d1",
      deadlineAt: 900,
      at: 10,
    },
    {
      id: "a2",
      task: "t2",
      conv: null,
      kind: "approval",
      summary: "Global approve",
      revision: 1,
      digest: "d2",
      deadlineAt: 900,
      at: 15,
    },
    {
      id: "a1",
      task: "t3",
      conv: "c1",
      kind: "approval",
      summary: "Run command",
      revision: 1,
      digest: "d3",
      deadlineAt: 900,
      at: 20,
    },
  ],
  tasks: [
    { id: "task-2", conv: "c2", objective: "Other room task", at: 5 },
    { id: "task-1", conv: "c1", objective: "Deploy check", at: 30 },
    { id: "task-null", conv: null, objective: "Old conversation task", at: 40 },
  ],
};

describe("chat/attention", () => {
  it("orders waiting items as approvals -> questions -> needs_attention tasks", () => {
    const items = waitingItems(sample, []);
    expect(
      items.map((item) => (item.kind === "task" ? `task:${item.task.id}` : `${item.kind}:${item.request.id}`)),
    ).toEqual(["approval:a2", "approval:a1", "question:q1", "task:task-2", "task:task-1", "task:task-null"]);
  });

  it("keeps a request of a listed room out of the group, and keeps every task and every request with no listed room", () => {
    const own: Attention = {
      requests: [...sample.requests, { ...sample.requests[0], id: "self", conv: "self" }],
      tasks: sample.tasks,
    };
    const ids = (listed: string[]) =>
      waitingItems(own, listed).map((item) => (item.kind === "task" ? item.task.id : item.request.id));
    expect(ids(["c1", "c2"])).toEqual(["a2", "self", "task-2", "task-1", "task-null"]);
    // The main room shows the requests of the agent's own turns.
    expect(ids(["chat", "c1"])).toEqual(["a2", "task-2", "task-1", "task-null"]);
  });

  it("scopes room requests strictly to conv, excluding telegram and null from unrelated rooms", () => {
    const withTelegram: Attention = {
      requests: [
        ...sample.requests,
        {
          id: "tg1",
          task: "t4",
          conv: "telegram",
          kind: "approval",
          summary: "Telegram confirm",
          revision: 1,
          digest: "d4",
          deadlineAt: 900,
          at: 25,
        },
      ],
      tasks: sample.tasks,
    };
    const items = waitingItems(withTelegram, []);
    expect(items.some((item) => item.kind !== "task" && item.request.conv === "telegram")).toBe(true);
    expect(items.some((item) => item.kind !== "task" && item.request.conv === null)).toBe(true);
    expect(items.some((item) => item.kind === "task" && item.task.conv === null)).toBe(true);

    const roomC1 = forRoom(withTelegram, "c1");
    expect(roomC1.map((r) => r.id)).toEqual(["q1", "a1"]);
    expect(waitingCount(withTelegram, "c1")).toBe(3);
    expect(waitingCount(withTelegram, "missing")).toBe(0);
  });

  it("surfaces proactive self requests in the main chat room while keeping space rooms isolated", () => {
    const withSelf: Attention = {
      requests: [
        ...sample.requests,
        {
          id: "prop-1",
          task: "t-prop",
          conv: "self",
          kind: "proposal",
          summary: "[Proposal] Release draft",
          revision: 1,
          digest: "dp",
          deadlineAt: 900,
          at: 30,
        },
      ],
      tasks: sample.tasks,
    };
    expect(forRoom(withSelf, "chat").map((r) => r.id)).toEqual(["prop-1"]);
    expect(forRoom(withSelf, "c1").map((r) => r.id)).toEqual(["q1", "a1"]);
  });
});
