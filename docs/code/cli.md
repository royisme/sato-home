# Command-line programs

Read by: a worker whose item adds or changes a command-line program (arguments, subcommands, `--help`, a prompt,
secret input), and its reviewer. The other code rules are [standard.md](standard.md).

Source, the owner (2026-11-24): 「如果没有规范的话，那就用开源的cli框架来实现吧，而不是这样从0开始自己做，这太业余了」;
「统一都换成开源框架，写进规范」; on t8v's proposal (`commander` + `@commander-js/extra-typings`, C1-C7):
「commander + @commander-js/extra-typings 可能更好吧」, 「可以，发给t8m」; on the existing CLIs: 「现在全部迁移」; on
secret input: 「加 C8」.

## Rules

- C1. A command-line program is built on `commander` with `@commander-js/extra-typings`, both pinned to the same
  exact version in the root `package.json`; `Command`, `CommanderError`, `Option`, `Argument` are imported from
  `@commander-js/extra-typings`. No hand-parsed `argv`, no `switch (command)`. The existing CLIs (`homeagent`,
  `voice-notes`, `voice-live`, the gateway's `canary` and `verify:real` entries) migrate now, not when next touched;
  dev scripts under `scripts/` are not migrated.
- C2. The entry exports `runCli(argv: string[], deps): Promise<number>`, so a test runs it with fakes. The root
  `Command` calls `.exitOverride()` and `.configureOutput({ writeOut, writeErr })` through the CLI's `out`/`err`
  seam, parses with `await program.parseAsync(argv, { from: "user" })`, and returns `error.exitCode` for a
  `CommanderError`. Only the last line, `if (import.meta.main) process.exit(await runCli(process.argv.slice(2)))`,
  calls `process.exit`. A new `Command` is built on every call, because commander keeps parse state.
- C3. A subcommand is made with `parent.command("sub")`, which inherits `exitOverride` and `configureOutput`; one
  built apart and attached with `addCommand(sub)` calls `sub.copyInheritedSettings(parent)` first.
- C4. `--help` is generated from the tree: names, arguments, options and descriptions are declared on the commands,
  with no separate hand-kept help text. Context for people and agents that belongs to no single command (files
  written, state folder, exit status) goes in `.addHelpText("beforeAll" | "afterAll", …)`.
- C5. `-h`/`--help` and success write to stdout and exit 0; a usage or argument error and a runtime failure write to
  stderr and exit 1. `.showHelpAfterError()` is on, so a usage error shows commander's `error: …` line and the help.
- C6. `--help` and argument checks load nothing heavy (models, SQLite, page bundling, SDKs): a subcommand imports its
  implementation with `await import(…)` inside its `.action()`.
- C7. A secret or token is never an argument or a flag (`--api-key <value>`); it comes from a pipe on stdin, an
  environment variable, or the prompt of C8.
- C8. In a terminal, a secret is read with `@inquirer/password` (pinned exactly; the package exports the prompt as its default, not a named `password`):
  `(await import("@inquirer/password")).default({ message, mask: false, toggleMask: false }, { output: process.stderr })`, one prompt line naming what it
  wants, nothing of the input shown, Enter submits. The prompt runs only when `process.stdin.isTTY`; otherwise the
  secret comes from the pipe, read to its end, so `echo … | tool …` works. Any other question follows the same rule
  with an `@inquirer/*` prompt (`@inquirer/confirm` for y/N); with stdin not a terminal it is not asked and the
  safe answer holds. An error named `ExitPromptError` (Ctrl-C) exits 130 and writes nothing. The prompt is a seam in
  `deps` (null when stdin is not a terminal) and every test sets it, so no test reaches a real terminal.
- C9. A usage error never shows a value the user typed, because it can be a pasted key. The root's
  `configureOutput` sets `outputError: (text, write) => write(hideTyped(text))` (the Pattern; each app keeps its
  own copy): commander's `unknown command`, `unknown option`, `command-argument value` and `option … argument`
  lines show `'***'` for the value, and `too many arguments` drops the list after `but got N`. Names, counts,
  allowed choices and `(Did you mean …?)` stay.

## Pattern

```ts
import { Command, CommanderError, Option } from "@commander-js/extra-typings";

export async function runCli(argv: string[], deps: CliDeps): Promise<number> {
  let code = 0;
  const program = new Command("tool")
    .exitOverride()
    .configureOutput({
      writeOut: (s) => deps.out(s.replace(/\n$/, "")),
      outputError: (text, write) => write(hideTyped(text)),
      writeErr: (s) => deps.err(s.replace(/\n$/, "")),
    })
    .showHelpAfterError();
  program
    .command("start")
    .description("Starts a recording.")
    .addOption(new Option("--light <mode>", "ring light").choices(["on", "off"] as const))
    .action(async (opts) => {
      const { runStart } = await import("./start");
      code = await runStart(deps, opts.light !== "off");
    });
  try {
    await program.parseAsync(argv, { from: "user" });
    return code;
  } catch (error) {
    if (error instanceof CommanderError) return error.exitCode;
    deps.err(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

/** C9: commander's error line without a value the user typed; names, counts and choices stay. */
function hideTyped(text: string): string {
  return text
    .replace(/^(error: unknown (?:command|option) )'[\s\S]*'((?:\n\(Did you mean [^'\n]*\?\))?\n)$/, "$1'***'$2")
    .replace(/^(error: command-argument value )'[\s\S]*'( is invalid for argument '[^'\n]*'\.)/, "$1'***'$2")
    .replace(/^(error: option '[^'\n]*' argument )'[\s\S]*'( is invalid\.)/, "$1'***'$2")
    .replace(/^(error: too many arguments(?: for '[^'\n]*')?\. Expected \d+ arguments? but got \d+): [\s\S]*\.\n$/, "$1.\n");
}

if (import.meta.main) process.exit(await runCli(process.argv.slice(2), defaultDeps()));
```

## Facts behind the rules

t8v's probe (`.pi-runs/cli-standard/proposal-t8v.md`, Bun 1.4.4, TypeScript 7.0.2): `--help` writes through
`writeOut` and throws a `CommanderError` with exit code 0; an empty `argv` on a program with subcommands writes the
help through `writeErr`, exit code 1; every usage error exits 1; `.choices([...] as const)` types the option as the
union; `--help` starts in about 17 ms. The `@inquirer/password` options and the context `output` stream are from its
README (`docs/items/d-vnkeytty-1.evidence.md`); that it works under Bun in a real terminal is probed by d-vnkeytty-1
step 0.
