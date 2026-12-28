// A stand-in executor for S7 (`test/m3-restart.test.ts`): the smallest real child that behaves like
// the one `claude/executor.ts` spawns — its own process group (`detached: true` in the test), no
// output, no files, alive until something kills it. It must be killed by its group: nothing else here
// ends it. Started by `test/fixtures/orphan-parent.ts`, never by the server.

// A pending interval keeps Bun's event loop alive; `await new Promise(() => {})` alone would not.
setInterval(() => {}, 60_000);
