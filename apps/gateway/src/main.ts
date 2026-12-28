// The phase-1 server's entry module: the plist runs `bun --no-env-file <repo>/apps/gateway/src/main.ts`. The app
// itself is loaded dynamically inside a try (s-boot-1): a module that fails to load — or a
// `run()` that rejects before it listens — reaches `reportBootFailure`, so the owner hears once
// instead of a launchd crash loop in which no handler is alive to report. The only static import
// is the reporter, which imports node built-ins alone. `run()` lives in `./run.ts`; importers of
// the loop's exports import `./voice-loop` directly.

import { reportBootFailure } from "./ops/boot-failure";

if (import.meta.main) {
  try {
    const { run } = await import("./run");
    await run();
  } catch (error) {
    await reportBootFailure(error);
  }
}
