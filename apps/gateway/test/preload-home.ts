// Test preload: the whole bun test run uses fresh temp HOMEAGENT_HOME and PI_CODING_AGENT_DIR directories,
// never the real ~/.homeagent or ~/.pi/agent.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.HOMEAGENT_HOME = join(mkdtempSync(join(tmpdir(), "homeagent-test-")), "home");
process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "homeagent-pi-agent-"));
