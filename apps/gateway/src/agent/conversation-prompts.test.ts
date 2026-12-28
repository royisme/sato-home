// An owner turn starts with the tag its channel gave, and has none when the channel gives none.
// Heard notes and task facts retain their order; task reports carry facts only. Caller: `bun test`.

import { describe, expect, test } from "bun:test";
import type { Notification } from "../types";
import {
  HANDOFF_INPUT,
  reportInput,
  userInput,
} from "./conversation-prompts";
import { MockTaskController } from "./mock-tasks";
import { createTaskTools } from "./tools";

describe("userInput", () => {
  test("without a channel and without a heard note it is the text unchanged", () => {
    expect(userInput("fix the login test", undefined)).toBe("fix the login test");
  });

  test("a heard note stays the first line, as before", () => {
    expect(userInput("fix it", "the owner interrupted")).toBe("[the owner interrupted]\nfix it");
  });

  test("an owner turn starts with the tag its channel gave", () => {
    expect(userInput("fix the login test", undefined, { name: "chat", tag: "[chat]" })).toBe(
      "[chat]\nfix the login test",
    );
  });

  test("the channel tag comes before the heard note", () => {
    expect(userInput("fix it", "the owner interrupted", { name: "chat", tag: "[chat]" })).toBe(
      "[chat]\n[the owner interrupted]\nfix it",
    );
  });

  test("a channel without a tag adds no line, and an explicitly empty tag stays defined", () => {
    expect(userInput("hi", undefined, { name: "chat" })).toBe("hi");
    expect(userInput("hi", undefined, { name: "chat", tag: "" })).toBe("\nhi");
    expect(HANDOFF_INPUT.startsWith("[handoff]")).toBe(true);
  });

  test("the tasks line comes first, before the channel tag", () => {
    expect(userInput("hi", undefined, undefined, "[tasks] t1 running: a")).toBe("[tasks] t1 running: a\nhi");
    expect(userInput("hi", undefined, { name: "chat", tag: "[chat]" }, "[tasks] x")).toBe("[tasks] x\n[chat]\nhi");
  });
});

// A task report carries facts, not a reply: each notification becomes one line the model reads,
// and a question's own words never reach it (s-ask-3). The header's wording is not pinned here;
// the item that changed it is checked in review, not by a test.
describe("a task report carries facts, one line per result", () => {
  const failed: Notification = {
    id: "n-1",
    taskId: "t-1",
    revision: 2,
    kind: "failed",
    text: "Task t-1 failed: the sandbox did not start.",
  };

  // Purpose: each task result becomes one fact line, and a question's line carries no question text.
  test("each task result becomes one fact line, and a question's line carries no question text", () => {
    const question: Notification = {
      id: "n-2",
      taskId: "t-2",
      revision: 1,
      kind: "question",
      requestId: "req-1",
      text: "Which database should this use, sqlite or postgres?",
    };
    const input = reportInput([failed, question]);
    const lines = input.split("\n");

    // One line per notification, in today's format; the header adds none.
    expect(lines.filter((line) => line.startsWith("- "))).toHaveLength(2);
    expect(input).toContain("- failed, task t-1, revision 2: Task t-1 failed: the sandbox did not start.");
    expect(input).toContain("- question, task t-2, revision 1, request_id=req-1: ");
    // The question's own words and its options stay with the host: the owner answers on the phone.
    expect(input).not.toContain(question.text);
  });
});

// s-prog-5: a Chinese request gets a Chinese title and an English request an English title because
// start_task's description tells the voice model so; the sentence is pinned verbatim, with both examples.
describe("start_task's title is written in the owner's language (s-prog-5)", () => {
  const startTask = createTaskTools(new MockTaskController(), "session-1").find(
    (tool) => tool.name === "start_task",
  );

  test("the description asks for a title of at most 30 characters in the language the owner used", () => {
    const description = String(startTask?.description);
    expect(description).toContain(
      "Also give a title: a short name of the task, at most 30 characters, written in the language the owner used for the request (a Chinese request gets a Chinese title, an English request an English title)",
    );
  });

  test("the schema offers title as an optional string of at most 30 characters", () => {
    const schema = JSON.parse(JSON.stringify(startTask?.parameters)) as {
      required: string[];
      properties: Record<string, { type: string; minLength?: number; maxLength?: number }>;
    };
    expect(schema.properties.title).toMatchObject({ type: "string", minLength: 1, maxLength: 30 });
    expect(schema.required).not.toContain("title");
    expect(schema.required).toContain("objective");
  });
});
