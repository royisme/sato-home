// The Bash gate on the host with no sandbox (s-open-1, the default; r-gate-1, r-gate-2): a command
// runs unless its text names a hard stop, a key file, or a delete (`rm`) outside the agent home and
// the temp directory, which asks. A write that is not a delete (`>`, `cp`, `mv`, `tee`, a program) is
// not asked about, wherever it lands. A reader that parses part of the shell must match bash at every
// position, and three attempts that widened it each let new lines through (d-shell-1), so nothing here
// parses.
//
// What it claims, and all it claims: it stops a threat the text names. A variable, a substitution that
// builds a name, a glob, a quote or backslash inside a name, a `cd` with no directory, a program that
// takes the path another way (`find -delete`, `python -c`) or a script is not followed; only the
// sandbox (`executor.sandbox: srt`) holds a program that works around a pattern (architecture 2a, Guards).
// The paths are resolved by the same `target`/`root`/`secret` the file tools use, so a symlink and `..`
// are the kernel's answer, not a pattern's.
// Callers: claude/policy.ts (`decide`, Bash, `open: true`). A test replaces the temp roots (`Scope.temp`).

import { tmpdir } from "node:os";
import { BREAK, cutHeredocs, START, hardStop, unquote } from "./hard-stops";
import { allow, ask, deny, inside, root, secret, target, type Scope, type Verdict } from "./scope";

/** A word of the unquoted line for the key check: split at whitespace and `; & | ( ) < > { }` and the backquote. */
const WORD_BREAK = /[\s;&|()<>{}\x60]+/;

/**
 * `rm` at a command position (`/bin/rm` too), then the rest of its command up to the next `; & | \n`,
 * `<` or `>`. Must not match `rmdir` or `git rm` (not at a command position).
 * Linear: START is (hard-stops.ts), and the rest is one character class that cannot hold its own end.
 */
const WRITER = new RegExp(String.raw`${START}(?:[^${BREAK}]*/)?(rm)(?=$|\s)([^;&|\n<>]*)`, "g");

/** The `cd` or `pushd` at a command position and the rest of its command. Must not match `cdk` or `echo cd`. */
const CD = new RegExp(String.raw`${START}(?:[^${BREAK}]*/)?(?:cd|pushd)(?=$|\s)([^;&|\n<>]*)`, "g");

/** The words of a command's rest that are operands: whitespace-separated, not an option. */
const operands = (rest: string) => rest.split(/\s+/).filter((word) => word !== "" && !word.startsWith("-"));

export function openVerdict(command: string, ctx: Scope): Verdict {
  const stop = hardStop(command, ctx.ownerStops, ctx.valueCommand);
  if (stop?.decision === "deny") return stop;
  const plain = unquote(cutHeredocs(command, "all"));
  // An unclosed quote or escape: the hard stops already hold the unreadable deny for it.
  if (plain === undefined) return stop!;

  for (const word of plain.split(WORD_BREAK).filter((part) => part !== "")) {
    const value = word.includes("=") ? [word, word.slice(word.indexOf("=") + 1)] : [word];
    for (const path of value.filter((part) => part !== "")) {
      const real = target(ctx, path);
      const key = secret(real, ctx.home);
      if (key !== undefined) return deny(`Bash: ${real} is ${key}`);
    }
  }
  if (stop !== undefined) return stop;

  const home = root(ctx);
  const temps = (ctx.temp ?? ["/tmp", tmpdir()]).map((dir) => target(ctx, dir));
  const outside = (word: string) =>
    (word.startsWith("~") && !word.startsWith("~/")) ||
    ![home, ...temps].some((dir) => inside(target(ctx, word), dir));

  // Operand words of `rm` in line order; one that names its target with a variable or substitution is skipped.
  const deletes = [...plain.matchAll(WRITER)]
    .flatMap((match) => operands(match[2]!))
    .filter((word) => !/[$\x60]/.test(word));

  const out = deletes.find(outside);
  if (out !== undefined) return ask(`Bash: deleting ${out}, outside the agent home`);

  // Every relative operand above is read against the task's cwd, so a `cd` out of the home before a
  // delete means that delete lands elsewhere. Only `cd` and `pushd` with a directory the line names.
  if (deletes.some((word) => !word.startsWith("/") && !word.startsWith("~"))) {
    const away = [...plain.matchAll(CD)].flatMap((match) => operands(match[1]!)).find(outside);
    if (away !== undefined) return ask(`Bash: a delete after cd ${away}, outside the agent home`);
  }
  return allow("Bash: on the host, no hard stop");
}
