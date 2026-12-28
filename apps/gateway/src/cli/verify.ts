// The real verifier's entry (s-verify-1): `bun run verify:real <case>|all`. One line per case on
// the console, one result file per case under `~/.homeagent/verify/`, and exit code 0 only when
// no case failed. Runs `--no-env-file`, like the canary: a verdict never depends on an environment
// file of the working directory. The arguments come from `entry-args.ts`. `../verify/run` loads before
// parsing for the case names and reads config, so `--help` still reads config; the rest loads after
// parsing (docs/code/cli.md C6; r-hacli-2).

import { verifyArgs } from "./entry-args";

/** Where the gateway keeps its one sqlite file (`run.ts`'s own constant). */
const SERVER_DB = ".local/homeagent.sqlite";

if (import.meta.main) {
  // The case names are the choices of `<case>`, so they are read before parsing; `verify` itself comes with them.
  const { CASE_NAMES, anyFailed, verify } = await import("../verify/run");
  const asked = await verifyArgs(process.argv.slice(2), CASE_NAMES, {
    out: (text) => console.log(text),
    err: (text) => console.error(text),
  });
  if (typeof asked === "number") process.exit(asked);
  const { envSecretValues } = await import("../agent/memory");
  const { config, resolveEnv } = await import("../config");
  const { homeDir } = await import("../config/store");
  const { runCanary } = await import("../ops/canary");
  const { gitHead } = await import("../ops/self-restart");
  const { smokeCases } = await import("../ops/verify-job");
  const { headCommitAt, readOnlyDatabase } = await import("../verify/live");
  const names = asked.case === "all" ? CASE_NAMES : asked.case === "smoke" ? smokeCases() : [asked.case];
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const deps = {
    home: homeDir(),
    now: () => Date.now(),
    timeZone: config.quietHours.timeZone,
    head: gitHead(process.cwd()),
    headAt: headCommitAt(process.cwd()),
    alive,
    database: () => readOnlyDatabase(SERVER_DB),
    envValues: envSecretValues(resolveEnv()),
    canary: (options: { home: string }) => runCanary(options),
    // `--executor pi|claude` picks the backend the executor cases run their tasks on (default pi).
    executor: asked.executor,
  };
  const results = await verify(names, deps);
  for (const name of names) {
    const result = results[name]!;
    console.log(`${name} ${result.status} ${result.reason}`);
  }
  process.exit(anyFailed(results) ? 1 : 0);
}
