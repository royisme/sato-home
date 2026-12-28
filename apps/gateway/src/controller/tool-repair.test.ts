// Purpose: tool argument repair maps a model's near-miss arguments onto the tool's schema (aliases, case, scalar and JSON coercion, one nested level) and never alters valid keys.
import { expect, test } from "bun:test";
import { repairToolArguments } from "./tool-repair";

const schema = {
  type: "object",
  properties: {
    file_path: { type: "string" }, maxResults: { type: "integer" }, startLine: { type: "number" },
    recursive: { type: "boolean" }, tags: { type: "array", items: { type: "string" } }, options: { type: "object", properties: { timeoutMs: { type: "number" } } },
  },
};

test("camelCase, snake_case and kebab-case keys map onto the schema's own key", () => {
  expect(repairToolArguments(schema, { filePath: "a.txt", max_results: 5, "start-line": 3 })).toEqual({
    args: { file_path: "a.txt", maxResults: 5, startLine: 3 },
    repairs: ["renamed:filePath->file_path", "renamed:max_results->maxResults", "renamed:start-line->startLine"],
  });
});

test("a common alias maps only onto a key the schema has and the call did not give", () => {
  const tools = { type: "object", properties: { command: { type: "string" }, query: { type: "string" }, url: { type: "string" }, path: { type: "string" } } };
  expect(repairToolArguments(tools, { cmd: "ls", q: "weather", href: "https://example.com", filename: "x.md" }).args)
    .toEqual({ command: "ls", query: "weather", url: "https://example.com", path: "x.md" });
  // `content` is not in this schema, so `text` stays as it was.
  expect(repairToolArguments(tools, { command: "ls", text: "hi" })).toEqual({ args: { command: "ls", text: "hi" }, repairs: [] });
});

test("a provided schema key is never overwritten by an alias or a renamed key", () => {
  const given = { file_path: "real.txt", filePath: "other.txt", path: "third.txt" };
  const out = repairToolArguments(schema, given);
  expect(out.args).toBe(given);
  expect(out.repairs).toEqual([]);
});

test("strings are coerced to the declared number, integer, boolean, array and object types", () => {
  expect(repairToolArguments(schema, { maxResults: "42", startLine: "3.5", recursive: " TRUE ", tags: '["a","b"]', options: '{"timeoutMs":"9"}' }).args)
    .toEqual({ maxResults: 42, startLine: 3.5, recursive: true, tags: ["a", "b"], options: { timeoutMs: 9 } });
});

test("a string that does not fit its type stays as it was", () => {
  const given = { maxResults: "3.5", startLine: "12px", recursive: "yes", tags: "a,b", file_path: "42" };
  expect(repairToolArguments(schema, given)).toEqual({ args: given, repairs: [] });
});

test("a JSON-encoded object string is parsed first, then repaired", () => {
  expect(repairToolArguments(schema, '{"filePath":"a.txt"}')).toEqual({
    args: { file_path: "a.txt" }, repairs: ["parsed_json_string", "renamed:filePath->file_path"],
  });
  expect(repairToolArguments(schema, "not json")).toEqual({ args: "not json", repairs: [] });
});

test("repair goes one level into nested objects and array items", () => {
  const nested = { type: "object", properties: {
    edits: { type: "array", items: { type: "object", properties: { oldText: { type: "string" }, newText: { type: "string" } } } },
    options: { type: "object", properties: { timeoutMs: { type: "number" } } },
  } };
  expect(repairToolArguments(nested, { edits: [{ old_string: "a", new_string: "b" }], options: { timeout_ms: "5" } })).toEqual({
    args: { edits: [{ oldText: "a", newText: "b" }], options: { timeoutMs: 5 } },
    repairs: ["aliased:edits.0.old_string->edits.0.oldText", "aliased:edits.0.new_string->edits.0.newText", "renamed:options.timeout_ms->options.timeoutMs", "coerced:options.timeoutMs:number"],
  });
});

test("repaired arguments repair to themselves, and a valid call comes back as the same object", () => {
  const first = repairToolArguments(schema, { filePath: "a.txt", maxResults: "2" });
  const second = repairToolArguments(schema, first.args);
  expect(second.repairs).toEqual([]);
  expect(second.args).toBe(first.args);
});
