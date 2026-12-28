// The stand-in "homeagent process" of S7 (`test/m3-restart.test.ts`): it spawns N stand-in executors
// (`stand-in.ts`) in their own process groups, prints their real pid and pgid as one JSON line, then
// waits to be SIGKILLed like the parent of a real executor is. Its children must outlive it, so the
// test gains a true orphan whose group is what recovery has to kill.
//
// Usage: bun test/fixtures/orphan-parent.ts <count>

import { spawn } from "node:child_process";
import { join } from "node:path";

const count = Number(Bun.argv[2] ?? "1");
const standIn = join(import.meta.dir, "stand-in.ts");

const spawned: { pid: number; pgid: number }[] = [];
for (let index = 0; index < count; index++) {
  const child = spawn(process.execPath, [standIn], { detached: true, stdio: "ignore" });
  child.unref();
  // `detached: true` makes the child its own group leader, so its pgid is its pid (executor.ts).
  if (child.pid !== undefined) spawned.push({ pid: child.pid, pgid: child.pid });
}

process.stdout.write(`${JSON.stringify(spawned)}\n`);
setInterval(() => {}, 60_000);
