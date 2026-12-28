// The arguments of the gateway's two entry points, `canary` and `verify:real`, declared on commander with
// `@commander-js/extra-typings` (docs/code/cli.md C1-C6; r-hacli-2). Kept apart from the entries so a test parses
// them without loading config, store or channel (C6).
//
// Callers: the `import.meta.main` blocks of `cli/canary.ts` and `cli/verify.ts`.
// Test seams: `io` is where commander writes the help and the error line.

import { Argument, Command, CommanderError, Option } from "@commander-js/extra-typings";
import { hideTyped } from "./usage-error";

type EntryIo = {
  out: (text: string) => void;
  err: (text: string) => void;
};

/** The one-line note today's canary usage carried about what `--notify` changes. */
const NOTIFY_DESCRIPTION = "a failure texts the owner only with --notify; daily timer is off";

/** A command of this file: a new one per call, because commander keeps parse state (C2). */
const entry = (name: string, io: EntryIo): Command =>
  new Command(name)
    .exitOverride()
    .configureOutput({
      writeOut: (text) => io.out(text.replace(/\n$/, "")),
      outputError: (text, write) => write(hideTyped(text)),
      writeErr: (text) => io.err(text.replace(/\n$/, "")),
    })
    .showHelpAfterError()
    .allowExcessArguments(false);

/**
 * The canary's arguments, or the exit code commander asks for: 0 for `--help`, 1 for a usage error (C5).
 */
export async function canaryArgs(argv: string[], io: EntryIo): Promise<{ notify: boolean } | number> {
  const program = entry("canary", io)
    .requiredOption("--once", "Runs the canary task once and prints one JSON line; exit 0 only when it passed.")
    .option("--notify", NOTIFY_DESCRIPTION);
  try {
    await program.parseAsync(argv, { from: "user" });
  } catch (error) {
    if (error instanceof CommanderError) return error.exitCode;
    throw error;
  }
  return { notify: program.opts().notify === true };
}

/**
 * The verifier's arguments, or the exit code commander asks for (C5). `cases` are the names the verifier knows,
 * read before parsing because they are the choices of `<case>`.
 */
export async function verifyArgs(
  argv: string[],
  cases: readonly string[],
  io: EntryIo,
): Promise<{ case: string; executor?: "pi" | "claude" } | number> {
  const program = entry("verify:real", io)
    .addArgument(
      new Argument("<case>", "The case to run: one of the choices, smoke (the run after a new build) or all.").choices([
        ...cases,
        "smoke",
        "all",
      ]),
    )
    .addOption(
      new Option("--executor <kind>", "The backend the executor cases run their tasks on (default pi).").choices([
        "pi",
        "claude",
      ] as const),
    );
  try {
    await program.parseAsync(argv, { from: "user" });
  } catch (error) {
    if (error instanceof CommanderError) return error.exitCode;
    throw error;
  }
  return { case: program.processedArgs[0], executor: program.opts().executor };
}
