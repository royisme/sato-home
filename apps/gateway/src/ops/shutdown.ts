// Signal shutdown handler, split out of `run.ts` under standard.md (Z1).
// Installs SIGINT/SIGTERM handlers once, guards duplicate signals, runs cleanup steps in order, and exits.

/** Register SIGINT and SIGTERM handlers to run `mark(signal)`, await each step in order, and exit. */
export function onShutdown(
  mark: (signal: string) => void,
  steps: (() => unknown)[],
  code: number,
): void {
  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    mark(signal);
    for (const step of steps) await step();
    process.exit(code);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}
