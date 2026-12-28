// Schema-driven repair of a model's tool arguments (k-toolrepair-1, modelled on Alma's tool runtime). A model often
// sends a JSON string instead of an object, a key in the wrong case (`filePath` for `file_path`), a common alias
// (`cmd` for `command`) or a scalar as a string. `repairToolArguments` maps such arguments onto the tool's own
// schema: it renames only keys the schema does not know onto schema keys that are missing, never overwrites a
// provided key, coerces a string to the primitive type a property declares, and goes one level into nested objects.
// It is pure, and returns the given value itself with no repairs when nothing changed.
//
// Caller: `controller/tool-runtime.ts` (`guarded`), only after validation failed, so a valid call is never altered.

type Json = Record<string, unknown>;

const isRecord = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

/** A key lowercased with `_` and `-` removed, so camelCase, snake_case and kebab-case of one name are equal. */
const normal = (key: string): string => key.toLowerCase().replace(/[_-]/g, "");

/** Schema key -> the names models use for it instead, compared normalized; a target applies only when the schema has it. */
const ALIASES: Record<string, string[]> = {
  path: ["file_path", "filepath", "file", "filename"],
  file_path: ["path", "file", "filename"],
  command: ["cmd", "shell", "script"],
  query: ["q", "search", "search_query", "keyword"],
  url: ["uri", "link", "href"],
  content: ["text", "body", "data"],
  cwd: ["dir", "directory", "folder", "workdir"],
  oldText: ["old_string", "oldString", "find"],
  old_string: ["old_text", "oldText", "find"],
  newText: ["new_string", "newString", "replace"],
  new_string: ["new_text", "newText", "replace"],
};

/** A whole decimal number: `42`, `-3.5`; not ``, `1e3`, `0x10` or `12px`. */
const NUMERIC = /^-?\d+(\.\d+)?$/;

/** A JSON string parsed when it is the wanted shape; otherwise undefined. */
const parsedAs = (text: string, want: "array" | "object"): unknown => {
  const trimmed = text.trim();
  if (!trimmed.startsWith(want === "array" ? "[" : "{")) return undefined;
  try {
    const value: unknown = JSON.parse(trimmed);
    return (want === "array" ? Array.isArray(value) : isRecord(value)) ? value : undefined;
  } catch {
    return undefined;
  }
};

/** A string coerced to the primitive `type` of its property; undefined when it does not fit. */
const coerced = (type: unknown, value: string): unknown => {
  const trimmed = value.trim();
  if ((type === "number" || type === "integer") && NUMERIC.test(trimmed)) {
    const number = Number(trimmed);
    return type === "number" || Number.isInteger(number) ? number : undefined;
  }
  if (type === "boolean" && /^(true|false)$/i.test(trimmed)) return trimmed.toLowerCase() === "true";
  if (type === "array" || type === "object") return parsedAs(value, type);
  return undefined;
};

/** One object repaired against `schema`; `depth` 0 is the arguments, and repair goes into nested objects once. */
function repairObject(schema: Json, args: Json, prefix: string, depth: number, repairs: string[]): Json {
  const properties = schema.properties;
  if (!isRecord(properties)) return args;
  let out = args;
  const change = () => (out === args ? (out = { ...args }) : out);
  // 1. Unknown keys onto missing schema keys: case and separators first, then the alias table.
  const unknown = () => Object.keys(out).filter((key) => !(key in properties));
  const missing = (key: string) => key in properties && !(key in out);
  for (const key of unknown()) {
    const target = Object.keys(properties).find((name) => missing(name) && normal(name) === normal(key));
    if (target === undefined) continue;
    const next = change();
    next[target] = next[key];
    delete next[key];
    repairs.push(`renamed:${prefix}${key}->${prefix}${target}`);
  }
  for (const key of unknown()) {
    const target = Object.keys(ALIASES).find((name) => missing(name) && ALIASES[name]!.some((alias) => normal(alias) === normal(key)));
    if (target === undefined) continue;
    const next = change();
    next[target] = next[key];
    delete next[key];
    repairs.push(`aliased:${prefix}${key}->${prefix}${target}`);
  }
  // 2. Scalars to their declared type, then one level into nested objects and array items.
  for (const [name, sub] of Object.entries(properties)) {
    if (!isRecord(sub) || !(name in out)) continue;
    let value = out[name];
    if (typeof value === "string") {
      const fixed = coerced(sub.type, value);
      if (fixed !== undefined) {
        value = fixed;
        change()[name] = fixed;
        repairs.push(`coerced:${prefix}${name}:${String(sub.type)}`);
      }
    }
    if (depth > 0) continue;
    if (isRecord(value) && isRecord(sub.properties)) {
      const inner = repairObject(sub, value, `${prefix}${name}.`, depth + 1, repairs);
      if (inner !== value) change()[name] = inner;
    }
    const items = sub.items;
    const array = value;
    if (Array.isArray(array) && isRecord(items) && isRecord(items.properties)) {
      const list = array.map((item, index) => (isRecord(item) ? repairObject(items, item, `${prefix}${name}.${index}.`, depth + 1, repairs) : item));
      if (list.some((item, index) => item !== array[index])) change()[name] = list;
    }
  }
  return out;
}

/** The arguments mapped onto `schema`, with one entry per repair; `rawArgs` itself and no repairs when nothing changed. */
export function repairToolArguments(schema: unknown, rawArgs: unknown): { args: unknown; repairs: string[] } {
  const repairs: string[] = [];
  let args = rawArgs;
  if (typeof rawArgs === "string") {
    const parsed = parsedAs(rawArgs, "object");
    if (parsed !== undefined) {
      args = parsed;
      repairs.push("parsed_json_string");
    }
  }
  if (isRecord(schema) && isRecord(args)) args = repairObject(schema, args, "", 0, repairs);
  return repairs.length === 0 ? { args: rawArgs, repairs } : { args, repairs };
}
