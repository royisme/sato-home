// The persisted config holds only the owner's overrides (s-cfgov-1): `config.json` is a diff against
// the schema defaults, so a default that changes in the code reaches a gateway that never set it.
// These helpers are pure: the merge of a base with a patch, the diff that is its inverse, the paths
// that differ and the value at a dotted path.

/** A JSON object; the config and every one of its sections is one. */
type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** True when the two values are the same JSON value. */
export function sameValue(left: unknown, right: unknown): boolean {
  if (isObject(left) && isObject(right)) {
    const keys = Object.keys(left);
    return keys.length === Object.keys(right).length && keys.every((key) => key in right && sameValue(left[key], right[key]));
  }
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, index) => sameValue(item, right[index]));
  }
  return left === right;
}

/**
 * `base` with `patch` merged over it: two objects merge key by key, everything else is replaced
 * (an array is a value of its own, never merged item by item). The base is never mutated.
 */
export function mergeValue(base: unknown, patch: unknown): unknown {
  if (!isObject(base) || !isObject(patch)) return patch;
  const out: Json = { ...base };
  for (const [key, value] of Object.entries(patch)) out[key] = mergeValue(out[key], value);
  return out;
}

/**
 * The diff that, merged over `base`, gives `value`: only the leaves that differ from the base.
 * `undefined` when the two are the same.
 */
export function diffValue(base: unknown, value: unknown): unknown {
  if (sameValue(base, value)) return undefined;
  if (isObject(base) && isObject(value)) {
    const diff: Json = {};
    for (const [key, item] of Object.entries(value)) {
      const part = diffValue(base[key], item);
      if (part !== undefined) diff[key] = part;
    }
    return Object.keys(diff).length === 0 ? undefined : diff;
  }
  return value;
}

/** The dotted paths of the leaves that differ between `base` and `value`. */
export function diffPaths(base: unknown, value: unknown, prefix = ""): string[] {
  if (sameValue(base, value)) return [];
  if (isObject(base) && isObject(value)) {
    return Object.entries(value).flatMap(([key, item]) =>
      diffPaths(base[key], item, prefix === "" ? key : `${prefix}.${key}`));
  }
  return [prefix];
}

/** The value at a dotted path; undefined when the path is not there. */
export function getPath(value: unknown, dotted: string): unknown {
  return dotted.split(".").reduce<unknown>((node, key) => (isObject(node) ? node[key] : undefined), value);
}

/**
 * A copy of `value` with the dotted path replaced by `replacement`. The path's parents are created
 * when they are missing; the value itself is never mutated.
 */
export function setPath(value: unknown, dotted: string, replacement: unknown): unknown {
  const [key, ...rest] = dotted.split(".");
  const out: Json = isObject(value) ? { ...value } : {};
  out[key] = rest.length === 0 ? replacement : setPath(out[key], rest.join("."), replacement);
  return out;
}
