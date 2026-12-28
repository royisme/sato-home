// A save by another process reaches the live config (`refreshLiveConfig`, d-liveread-1): over a temporary
// HOMEAGENT_HOME and a real second process running the CLI, no model and no network. Caller: `bun test`.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { liveConfig, loadConfig, refreshLiveConfig, saveConfig } from "./store";

const MAIN = join(import.meta.dir, "../cli/main.ts");
const ROOT = join(import.meta.dir, "../../../..");

let home = "";
let before: typeof liveConfig.current;
const env = () => ({ HOMEAGENT_HOME: home });

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "homeagent-live-"));
  before = liveConfig.current;
});

afterEach(() => {
  liveConfig.current = before;
  rmSync(home, { recursive: true, force: true });
});

test("a CLI save in a second process reaches the live config; a load-only read does not hide it; a broken file keeps it; an in-process save applies at once", async () => {
  liveConfig.current = loadConfig(env()).config;
  expect(liveConfig.current.voice.tts.provider).toBe("fish");

  const child = Bun.spawn([process.execPath, "--no-env-file", MAIN, "config", "set", "voice.tts.provider", "elevenlabs", "--yes"], {
    cwd: ROOT,
    env: { ...process.env, HOMEAGENT_HOME: home },
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(await child.exited).toBe(0);

  // The load-only read of `GET /api/config`: its result is dropped and must not stamp the file as taken.
  loadConfig(env());
  expect(liveConfig.current.voice.tts.provider).toBe("fish");
  refreshLiveConfig(env());
  expect(liveConfig.current.voice.tts.provider).toBe("elevenlabs");

  const backups = readdirSync(join(home, "backups"));
  writeFileSync(join(home, "config.json"), "{ not json");
  refreshLiveConfig(env());
  expect(liveConfig.current.voice.tts.provider).toBe("elevenlabs");
  expect(existsSync(join(home, "config.broken.json"))).toBe(false);
  expect(readdirSync(join(home, "backups"))).toEqual(backups);

  saveConfig({ voice: { tts: { provider: "fish", model: "s2.1-pro-free" } } }, env());
  refreshLiveConfig(env());
  expect(liveConfig.current.voice.tts.provider).toBe("fish");
});
