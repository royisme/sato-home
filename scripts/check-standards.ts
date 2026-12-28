// The mechanical code rules for every tracked TypeScript file, the gateway, the scripts and apps/webui:
// S1 S2 S3 S4 S9, E4 and T2. Each message names the rule and its reason, so the prose need not.
// With no arguments it checks every tracked file; with paths it checks only those.
import { readFileSync } from "node:fs";

type Rule = { id: string; why: string; pattern: RegExp; skip?: (file: string) => boolean; allowedBy?: RegExp };

const isTest = (file: string) => /\.test\.tsx?$/.test(file);
const isTestSupport = (file: string) => isTest(file) || /fixture/.test(file) || /(^|\/)test\//.test(file);
const BOUNDARY = /(\/\/|\/\*|^\s*\*).*boundary:/;

// E4: existing gateway files that log through bare `console.*`. Existing, do not add: a new file uses the stage log.
export const OPEN_BREACHES = [
  "apps/gateway/src/agent/conversation.ts",
  "apps/gateway/src/agent/task-model.ts",
  "apps/gateway/src/ops/device-config.ts",
  "apps/gateway/src/ops/install.ts",
  "apps/gateway/src/ops/launchd.ts",
  "apps/gateway/src/ops/livekit-run.ts",
  "apps/gateway/src/ops/log.ts",
  "apps/gateway/src/wiring/base.ts",
  "apps/gateway/src/wiring/start.ts",
];

// A comment line may use the words, so these rules look at code lines only.
export const CODE_RULES: Rule[] = [
  { id: "S1", why: "any switches off checking for everything it touches; use unknown and narrow it", pattern: /:\s*any\b|\bas any\b|<any>/ },
  { id: "S2", why: "import names one by one so rg finds every use of a name", pattern: /^\s*import \* as / },
  { id: "S3", why: "no type-position import(...); use a normal import type", pattern: /\bimport\("[^"]*"\)\./ },
  {
    id: "S4",
    why: "never `as unknown as` outside a boundary, because a cast elsewhere claims a type nothing checked; mark a boundary with `// boundary: <why>` on or above the line",
    pattern: /\bas unknown as\b/,
    skip: isTestSupport,
    allowedBy: BOUNDARY,
  },
  {
    id: "E4",
    why: "gateway code outside cli/ logs through the stage log, not bare console.*, which skips the ndjson mirror and the scrub",
    pattern: /\bconsole\.(log|error|warn|info|debug)\(/,
    skip: (file) =>
      !file.startsWith("apps/gateway/src/") || file.startsWith("apps/gateway/src/cli/") || isTest(file) || OPEN_BREACHES.includes(file),
  },
];

// A suppression is a breach in a comment too, so this rule looks at every line.
const S9 = { id: "S9", why: "strict TypeScript passes with no suppression comment", pattern: /@ts-(ignore|expect-error|nocheck)/ };
const T2 = { id: "T2", why: "the first line of a test file is a comment that states its purpose" };

/** The breaches of one file, as `file:line: RULE reason` messages. */
export function checkText(file: string, text: string): string[] {
  const lines = text.split("\n");
  const found = lines.flatMap((line, i) => {
    const at = `${file}:${i + 1}:`;
    const suppression = S9.pattern.test(line) ? [`${at} ${S9.id} ${S9.why}`] : [];
    if (/^\s*(\/\/|\*|\/\*)/.test(line)) return suppression;
    const code = CODE_RULES.filter(
      (rule) =>
        !rule.skip?.(file) &&
        rule.pattern.test(line) &&
        !(rule.allowedBy && (rule.allowedBy.test(line) || rule.allowedBy.test(lines[i - 1] ?? ""))),
    ).map((rule) => `${at} ${rule.id} ${rule.why}`);
    return [...suppression, ...code];
  });
  const purpose = isTest(file) && !/^\s*(\/\/|\/\*)/.test(lines[0]) ? [`${file}:1: ${T2.id} ${T2.why}`] : [];
  return [...purpose, ...found];
}

// These files are out of scope: the rule table spells the very patterns it looks for, and the test feeds them in.
const SELF = ["scripts/check-standards.ts", "scripts/check-standards.test.ts"];
export const inScope = (file: string) =>
  /\.tsx?$/.test(file) && !SELF.includes(file);
const tracked = (): string[] =>
  new TextDecoder().decode(Bun.spawnSync(["git", "ls-files", "*.ts", "*.tsx"]).stdout).split("\n").filter(Boolean);

if (import.meta.main) {
  const files = (process.argv.length > 2 ? process.argv.slice(2) : tracked()).filter(inScope);
  const bad = files.flatMap((file) => {
    try {
      return checkText(file, readFileSync(file, "utf8"));
    } catch {
      return []; // deleted or renamed away
    }
  });
  if (bad.length > 0) {
    console.error(`Breaks the code standard:\n${bad.join("\n")}`);
    process.exit(1);
  }
}
