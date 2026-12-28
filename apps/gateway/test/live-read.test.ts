// The gateway's own `config.providers.tts` follows a CLI save made while it runs (d-liveread-1): a real child
// process over a temporary HOMEAGENT_HOME, no model and no network. Caller: `bun test`.

import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../../..");
const FIXTURE = join(ROOT, "apps/gateway/test/fixtures/live-read.ts");

test("a running process reads the TTS provider the CLI saved after it started", async () => {
  const home = mkdtempSync(join(tmpdir(), "homeagent-live-read-"));
  try {
    const child = Bun.spawn([process.execPath, "--no-env-file", FIXTURE], {
      cwd: ROOT,
      env: { ...process.env, HOMEAGENT_HOME: home },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ code, err }).toEqual({ code: 0, err: "" });
    expect(out.trim().split("\n")).toEqual(["fish", "elevenlabs"]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
