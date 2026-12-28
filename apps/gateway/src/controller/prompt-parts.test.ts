// Purpose: the prompt's parts are cut at the markers the host wrote, in join order with empty ones dropped, and each is marked first, same, appended, changed or new against the previous turn from hashes alone (k-ctxview-1).
import { expect, test } from "bun:test";
import { HOST_PREFIX } from "../agent/persona";
import { markParts, promptShape, systemParts } from "./prompt-parts";

test("a system text is cut into prefix, tree, persona files and thread text, and the parts join back to the input", () => {
  const system = `${HOST_PREFIX}\n\nTREE\n\n## SOUL\n\nsoul\n\n## MEMORY\n\nmem\n\n[thread] x`;
  const parts = systemParts(system);
  expect(parts.map((part) => part.name)).toEqual(["prefix", "tree", "SOUL", "MEMORY", "thread"]);
  expect(parts.map((part) => part.text).join("")).toBe(system);
  expect(parts[0]!.text).toBe(HOST_PREFIX);
});

test("a system text that does not start with the host prefix is one part, and a marker with nothing before it leaves no empty part", () => {
  expect(systemParts("SYSTEM")).toEqual([{ name: "system", text: "SYSTEM" }]);
  const bare = systemParts(`${HOST_PREFIX}\n\n## SOUL\n\nsoul`);
  expect(bare.map((part) => part.name)).toEqual(["prefix", "SOUL"]);
  expect(bare.map((part) => part.text).join("")).toBe(`${HOST_PREFIX}\n\n## SOUL\n\nsoul`);
});

test("the shape lists system, tools, history and facts in that order, drops a part of 0 characters, and hashes with SHA-256", () => {
  const shape = promptShape({ system: "SYSTEM", tools: "", history: ["a", "bc"], facts: [{ name: "now", text: "[now]" }, { name: "tag", text: "" }] });
  expect(shape.parts.map((part) => [part.group, part.name, part.chars])).toEqual([
    ["system", "system", 6], ["history", "history", 3], ["facts", "now", 5],
  ]);
  expect(shape.parts[0]!.hash).toBe(new Bun.CryptoHasher("sha256").update("SYSTEM").digest("hex"));
  expect(shape.parts[1]!.lines).toBe(2);
  expect(shape.history).toEqual(["a", "bc"].map((text) => new Bun.CryptoHasher("sha256").update(text).digest("hex")));
  expect(promptShape({ system: "S", tools: "[{}]", history: [], facts: [] }).parts.map((part) => part.name)).toEqual(["system", "tools"]);
});

test("every mark appears once: first, same, appended and changed history, changed and new", () => {
  const before = promptShape({ system: "SYSTEM", tools: "", history: ["a", "b"], facts: [{ name: "now", text: "t1" }, { name: "trigger", text: "hi" }] });
  const now = promptShape({
    system: "SYSTEM", tools: "", history: ["a", "b", "c"],
    facts: [{ name: "now", text: "t1" }, { name: "trigger", text: "again" }, { name: "tasks", text: "[tasks] t-1" }],
  });
  expect(markParts(now).map((part) => part.mark)).toEqual(["first", "first", "first", "first", "first"]);
  // system same, history appended, now same, trigger changed, tasks new
  expect(markParts(now, before).map((part) => [part.name, part.mark])).toEqual([
    ["system", "same"], ["history", "added"], ["now", "same"], ["trigger", "changed"], ["tasks", "new"],
  ]);
  const history = (messages: string[]) => promptShape({ system: "SYSTEM", tools: "", history: messages, facts: [] });
  const markOfHistory = (messages: string[]) => markParts(history(messages), before).find((part) => part.group === "history")!.mark;
  expect(markOfHistory(["a", "b"])).toBe("same");
  // The window slid, so the earlier messages are no longer the start.
  expect(markOfHistory(["b", "c"])).toBe("changed");
  // Fewer messages than before cannot have kept them all.
  expect(markOfHistory(["a"])).toBe("changed");
});
