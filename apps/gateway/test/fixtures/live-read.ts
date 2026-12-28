// Fixture of live-read.test.ts: prints the TTS provider the gateway's `config` gives, runs the CLI as a
// further real process to save another provider, and prints it again. Run with HOMEAGENT_HOME set.

import { join } from "node:path";
import { config } from "../../src/config";

const ROOT = join(import.meta.dir, "../../../..");
const MAIN = join(ROOT, "apps/gateway/src/cli/main.ts");

console.log(config.providers.tts.provider);

const child = Bun.spawn([process.execPath, "--no-env-file", MAIN, "config", "set", "voice.tts.provider", "elevenlabs", "--yes"], {
  cwd: ROOT,
  env: process.env,
  stdout: "pipe",
  stderr: "pipe",
});
if ((await child.exited) !== 0) {
  console.error(await new Response(child.stderr).text());
  process.exit(1);
}

console.log(config.providers.tts.provider);
