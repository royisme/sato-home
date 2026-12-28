// The entry, moved out of `main.ts`: `run()` lists the startup stages in order. Each stage is one
// module under `wiring/` (base, tasks, conversation, jobs, controller, channels, delivery, start),
// so an item grows one stage file and not this one (d-runsplit-1). It opens the database and the
// conversation, wires the loop (tools, persona, memory, contact and escalation) and waits for Ctrl-C.
// `bun run start` still starts `apps/gateway/src/main.ts`; only that file has the
// `import.meta.main` check, and it calls `run()` from here.
// Who calls it: `main.ts` only. This file calls the `wiring/` stages and nothing else; they call
// `voice-loop.ts` (`startVoiceLoop`, and the shared `messageOf`/`KEYS_REQUIRED` helpers) and
// `real-tasks.ts` (`createRealTasks`), and neither of those imports this file back.

import { startBase } from "./wiring/base";
import { wireTasks } from "./wiring/tasks";
import { openMain } from "./wiring/conversation";
import { wireJobs } from "./wiring/jobs";
import { wireController } from "./wiring/controller";
import { wireChannels } from "./wiring/channels";
import { wireDelivery } from "./wiring/delivery";
import { startServing } from "./wiring/start";

/** `bun run start`: open the database and the conversation, wire the loop, wait for Ctrl-C. */
export async function run() {
  // Each value is built before the code that reads it. Where two kernel parts need each other, the part built
  // first has one named call for it: `intake.wakeThrough` (wiring/delivery.ts) and `toolCatalog.cards()` (wiring/channels.ts).
  const base = await startBase();
  const tasks = await wireTasks(base);
  // The store stage ends with the threads read from their table, before any turn or tool can run (k-thread-1).
  await tasks.threads.load();
  const main = await openMain(base, tasks);
  const jobs = wireJobs(base, tasks, main);
  const turns = await wireController(base, tasks, main, jobs);
  const channels = wireChannels(base, tasks, main, jobs, turns);
  const deliver = wireDelivery(base, tasks, main, jobs, turns, channels);
  await startServing(base, tasks, main, jobs, turns, channels, deliver);
}
