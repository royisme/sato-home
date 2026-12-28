// Test preload: the whole bun test run uses a fresh temp HOMEAGENT_HOME, never the real ~/.homeagent.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.HOMEAGENT_HOME = join(mkdtempSync(join(tmpdir(), "homeagent-test-")), "home");
