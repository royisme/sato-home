// s-cfgov-1: the config file holds the owner's overrides only, so these helpers decide what is
// written and what a later default change reaches.
import { expect, test } from "bun:test";
import { diffPaths, diffValue, getPath, mergeValue, sameValue, setPath } from "./diff";
import { defaultConfig, type AppConfig } from "./schema";

test("the merge takes the patch over the base, key by key, and never mutates the base", () => {
  const base = { a: 1, nested: { x: "x", y: "y" }, list: [1, 2] };
  const merged = mergeValue(base, { nested: { y: "z" }, list: [3] }) as typeof base;
  expect(merged).toEqual({ a: 1, nested: { x: "x", y: "z" }, list: [3] });
  expect(base).toEqual({ a: 1, nested: { x: "x", y: "y" }, list: [1, 2] });
  // A value of another shape replaces the base's, it never merges into it.
  expect(mergeValue(base, { nested: "flat" })).toEqual({ a: 1, nested: "flat", list: [1, 2] });
});

test("the diff holds only what differs from the defaults, and merged back it is the same config", () => {
  const defaults = defaultConfig();
  const config: AppConfig = { ...defaults, task: { ...defaults.task, defaultModel: "m/own" } };
  const diff = diffValue(defaults, config);
  expect(diff).toEqual({ task: { defaultModel: "m/own" } });
  expect(mergeValue(defaults, diff)).toEqual(config);
  expect(diffValue(defaults, defaults)).toBeUndefined();
});

test("a default that changes in the code reaches a file that never set it", () => {
  const stored = JSON.parse(JSON.stringify({ task: { defaultModel: "m/own" } }));
  const defaults = defaultConfig();
  const changed = {
    ...defaults,
    task: { ...defaults.task, defaultModel: "m/new" },
    voice: { ...defaults.voice, tts: { provider: "fish", model: "s2.1-new" } },
  };
  const merged = mergeValue(changed, stored) as AppConfig;
  // The owner's own value stands; a default they never set is the changed one.
  expect(merged.task.defaultModel).toBe("m/own");
  expect(merged.voice.tts.model).toBe("s2.1-new");
});

test("the paths that differ name the leaves the owner set", () => {
  const defaults = defaultConfig();
  expect(diffPaths(defaults, { task: { defaultModel: "m/own" } })).toEqual(["task.defaultModel"]);
  expect(diffPaths(defaults, { controller: { llm: { thinking: "high" } } })).toEqual(["controller.llm.thinking"]);
  expect(diffPaths(defaults, defaults)).toEqual([]);
});

test("the value at a dotted path is read and written without touching the rest", () => {
  const defaults = defaultConfig();
  expect(getPath(defaults, "controller.llm.model")).toBe(defaults.controller.llm.model);
  expect(getPath(defaults, "nope.nope")).toBeUndefined();
  const changed = setPath(defaults, "controller.llm.model", "other/model") as AppConfig;
  expect(changed.controller.llm.model).toBe("other/model");
  expect(changed.controller.llm.thinking).toBe(defaults.controller.llm.thinking);
  expect(defaults.controller.llm.model).toBe(defaultConfig().controller.llm.model);
});

test("two values are the same when their JSON is the same", () => {
  expect(sameValue({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] })).toBe(true);
  expect(sameValue({ a: 1 }, { a: 1, b: undefined })).toBe(false);
  expect(sameValue([1, 2], [2, 1])).toBe(false);
});
