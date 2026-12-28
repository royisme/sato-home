// A source file is at most 500 lines (project rule). With no arguments it checks every tracked
// .ts/.tsx file; with paths (the pre-commit hook passes the staged ones) it checks only those.
import { readFileSync } from "node:fs";

const MAX = 500;

// Test files (*.test.ts, *.test.tsx, anything under a test/ directory) are exempt: splitting them has no value.
const isTest = (file: string): boolean => /\.test\.tsx?$/.test(file) || /(^|\/)test\//.test(file);

const tracked = (): string[] =>
  new TextDecoder().decode(Bun.spawnSync(["git", "ls-files", "*.ts", "*.tsx"]).stdout).split("\n").filter(Boolean);

const files = (process.argv.length > 2 ? process.argv.slice(2) : tracked()).filter(
  (f) => /\.tsx?$/.test(f) && !isTest(f),
);
const bad: string[] = [];
for (const file of files) {
  let lines: number;
  try {
    lines = readFileSync(file, "utf8").split("\n").length - 1;
  } catch {
    continue; // deleted or renamed away
  }
  if (lines > MAX) bad.push(`${file}: ${lines} lines (limit ${MAX})`);
}
if (bad.length > 0) {
  console.error(`Files over the ${MAX}-line limit; split them by responsibility:\n${bad.join("\n")}`);
  process.exit(1);
}
