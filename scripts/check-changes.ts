// W3 for `changes/*.md`: the first line starts with a verb class that says what the owner gets.
// `internal` alone is the one other value; gen-changelog.ts skips such an entry.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const W3 = "W3: a change entry's first line starts with `Added:`, `Changed:`, `Fixed:` or `Removed:` and says what the owner gets";

/** Names the entries under `dir` whose first line breaks W3. */
export function checkChanges(dir: string): string[] {
  return readdirSync(dir)
    .filter((name) => name.endsWith(".md"))
    .sort()
    .flatMap((name) => {
      const first = readFileSync(join(dir, name), "utf8").split("\n")[0];
      return /^(Added|Changed|Fixed|Removed): /.test(first) || first.trim() === "internal"
        ? []
        : [`${join(dir, name)}:1: ${W3}`];
    });
}

if (import.meta.main) {
  const bad = checkChanges("changes");
  if (bad.length > 0) {
    console.error(bad.join("\n"));
    process.exit(1);
  }
}
