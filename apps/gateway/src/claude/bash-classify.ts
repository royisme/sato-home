import { ALLOWLIST, type Rule } from "./bash-allowlist";
import { cleanWord } from "./bash-token";
import { allow, ask, deny, inside, root, secret, target, type Scope, type Verdict } from "./scope";
import type { Segment } from "./shell-split";

const WRITE_PROGRAMS: Record<string, "all" | "last"> = { rm: "all", mv: "all", cp: "last", tee: "all" };
const READ_ONLY_GIT = new Set(["status", "diff", "log", "show", "branch"]);
const ALLOWED_REDIRECTS = new Set(["2>/dev/null", ">/dev/null", "2>&1"]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

const operands = (words: string[]): string[] => {
  let flagsDone = false;
  return words.filter((word) => {
    if (!flagsDone && word === "--") {
      flagsDone = true;
      return false;
    }
    return flagsDone || !word.startsWith("-") || word.length === 1;
  });
};

/** Preserve the previous accepted flags while checking values inside clusters too. */
const shortFlag = (rule: Rule | undefined, flag: string): { ok: boolean; value?: string } => {
  if (!rule) return { ok: false };
  if (rule.flags.includes(flag)) return { ok: true };
  const letters = flag.slice(1);
  if (/^\d+$/.test(letters)) return { ok: rule.flags.includes("-n"), value: letters };
  const first = `-${letters[0]}`;
  const ok = rule.flags.includes(first) && (
    rule.values?.includes(first) === true || /^\d+$/.test(letters.slice(1)) ||
    [...letters].every((letter) => rule.flags.includes(`-${letter}`))
  );
  for (let at = 1; at < flag.length; at += 1) {
    const name = `-${flag[at]}`;
    if (!rule.flags.includes(name)) break;
    if (rule.values?.includes(name)) return { ok, value: flag.slice(at + 1) || undefined };
  }
  return { ok };
};

const flagInfo = (rule: Rule | undefined, words: string[]) => {
  let valid = true;
  const values: string[] = [];
  for (const word of words) {
    if (word === "--") break;
    if (!word.startsWith("-") || word.length === 1) continue;
    if (word.startsWith("--")) {
      const equals = word.indexOf("=");
      const name = equals < 0 ? word : word.slice(0, equals);
      if (equals >= 0) values.push(word.slice(equals + 1));
      valid &&= rule?.flags.includes(name) ?? false;
    } else {
      const parsed = shortFlag(rule, word);
      valid &&= parsed.ok;
      if (parsed.value !== undefined) values.push(parsed.value);
    }
  }
  return { valid, values };
};

/** These denials run over the whole line before any token/redirect/allowlist question. */
export function denyWrites(segment: Segment, ctx: Scope): Verdict | undefined {
  if (segment.unreadable) return undefined;
  const outside = (path: string) => !inside(target(ctx, path), root(ctx));
  for (const redirect of segment.redirects) {
    if (redirect.op !== "<" && redirect.target.text !== "/dev/null" && outside(redirect.target.text)) {
      return deny(`Bash: ${redirect.target.text} is outside the agent home`);
    }
  }
  const texts = segment.words.map((word) => word.text);
  const programAt = ASSIGNMENT.test(texts[0] ?? "") ? 1 : 0;
  const program = texts[programAt];
  if (program !== undefined && Object.hasOwn(WRITE_PROGRAMS, program)) {
    const list = operands(texts.slice(programAt + 1));
    const path = (WRITE_PROGRAMS[program] === "last" ? list.slice(-1) : list).find(outside);
    if (path !== undefined) return deny(`Bash: ${path} is outside the agent home`);
  }
  return undefined;
}

const gitVerdict = (words: string[]): Verdict => {
  const [subcommand, ...args] = words;
  if (!READ_ONLY_GIT.has(subcommand)) return ask(`Bash: git ${subcommand ?? ""} is not read-only`);
  if (args.some((part) => ["--output", "-c", "--git-dir", "--ext-diff", "--textconv"].some((flag) => part.startsWith(flag)))) {
    return ask("Bash: git writes, changes configuration or invokes another program");
  }
  if (subcommand === "branch") {
    // -l with a branch name creates it; --list must be present to list matching names.
    const listOnly = args.includes("--list") || (args.length === 1 && args[0] === "-l");
    if (!listOnly || args.some((arg) => arg.startsWith("-") && arg !== "--list" && arg !== "-l")) {
      return ask("Bash: git branch is not a list-only invocation");
    }
  }
  return allow("Bash: a read-only git command");
};

/** The deny for the first of these paths that is a key or env file, matched on its real path. */
const keyVerdict = (paths: string[], ctx: Scope): Verdict | undefined => {
  for (const path of paths) {
    const real = target(ctx, path);
    const key = secret(real, ctx.home);
    if (key !== undefined) return deny(`Bash: ${real} is ${key}`);
  }
  return undefined;
};

export function classifySegment(segment: Segment, ctx: Scope): Verdict {
  if (segment.unreadable || segment.unsafe) return ask("Bash: unsupported shell syntax or control character");
  const [first, ...rest] = segment.words;
  if (first === undefined) return ask("Bash: a redirection without a command");
  const program = first.text;
  if (segment.redirects.some((redirect) => !ALLOWED_REDIRECTS.has(redirect.raw))) {
    return ask("Bash: only the exact no-op redirections are allowed");
  }
  if (!segment.words.every((word) => cleanWord(word, program === "grep" || program === "rg"))) {
    return ask("Bash: a word contains a character outside the token gate");
  }
  if (ASSIGNMENT.test(program)) return ask("Bash: an environment assignment");

  const words = rest.map((word) => word.text);
  const rule = Object.hasOwn(ALLOWLIST, program) ? ALLOWLIST[program] : undefined;
  const info = flagInfo(rule, words);
  // Check literal operands and attached values before any shortcut, including git.
  const key = keyVerdict([...operands([program, ...words]), ...info.values], ctx);
  if (key !== undefined) return key;
  if (program.includes("/")) return ask("Bash: the program is a path");
  if (program === "git") return gitVerdict(words);
  if (rule === undefined) return ask(`Bash: ${program} is not a read-only program`);
  if (!info.valid) return ask(`Bash: a flag is not allowed for ${program}`);
  if (rule.paths === "all") {
    // Treat pattern/count operands conservatively as paths too: none can hide an outside read.
    for (const path of operands(words)) {
      if (!inside(target(ctx, path), root(ctx))) return ask(`Bash: ${path} is outside the agent home`);
    }
  }
  return allow(`Bash: ${program} reads inside the task's scope`);
}
