import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";

export type PiSpawn = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

export function spawnPi(command: string, args: string[], options: SpawnOptions, run: PiSpawn = spawn): ChildProcess {
  const child = run(command, args, { ...options, stdio: ["pipe", "pipe", "pipe"], detached: true });
  // A child that already exited may report EPIPE on stdin.
  child.stdin?.on("error", () => undefined);
  return child;
}

/** LF only: U+2028/U+2029 are legal inside a JSON string, not record separators. */
export function readPiLines(child: ChildProcess, onWire: (record: Record<string, unknown>) => void): void {
  let buffer = "";
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    buffer += chunk;
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      const line = buffer.slice(0, index).replace(/\r$/, "");
      buffer = buffer.slice(index + 1);
      if (line !== "") {
        try {
          onWire(JSON.parse(line) as Record<string, unknown>);
        } catch {
          // Ignore stray non-protocol lines, as the executor always has.
        }
      }
      index = buffer.indexOf("\n");
    }
  });
}
