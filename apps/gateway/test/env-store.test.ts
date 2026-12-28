// env.json (s-env-1): precedence, repair, mode 600, backups, and no secret in an error.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadEnvFile, resolveEnv, resolveKey, saveEnvFile } from "../src/config/env-store";

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});
const home = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "env-"));
  homes.push(dir);
  return dir;
};

test("a non-blank shell variable wins, then the file, then nothing", () => {
  const dir = home();
  saveEnvFile({ GEMINI_API_KEY: "from-file", FISH_AUDIO_API_KEY: "fish-file", TELEGRAM_CHAT_ID: "" }, dir);
  const shell = { HOMEAGENT_HOME: dir, GEMINI_API_KEY: "from-shell", FISH_AUDIO_API_KEY: "" };
  expect(resolveEnv(shell)).toEqual({ GEMINI_API_KEY: "from-shell", FISH_AUDIO_API_KEY: "fish-file" });
  expect(resolveKey("TELEGRAM_CHAT_ID", shell)).toBeUndefined();
  expect(resolveKey("HOMEAGENT_WORKSPACE", shell)).toBeUndefined();
});

test("device-only keys are stored but never reach the server values", () => {
  const dir = home();
  saveEnvFile({ GEMINI_API_KEY: "g", HOMEAGENT_WIFI_PASS: "wifi-secret" }, dir);
  expect(resolveEnv({ HOMEAGENT_HOME: dir })).toEqual({ GEMINI_API_KEY: "g" });
  expect(resolveKey("HOMEAGENT_WIFI_PASS", { HOMEAGENT_HOME: dir })).toBe("wifi-secret");
});

test("the file is mode 600 and five backups are kept", () => {
  const dir = home();
  for (let i = 0; i < 7; i++) saveEnvFile({ GEMINI_API_KEY: `k${i}` }, dir);
  expect(statSync(join(dir, "env.json")).mode & 0o777).toBe(0o600);
  expect(readdirSync(join(dir, "backups")).filter((name) => name.startsWith("env-")).length).toBe(5);
});

test("a broken file is repaired from the newest good backup, else {}", () => {
  const dir = home();
  saveEnvFile({ GEMINI_API_KEY: "one" }, dir);
  saveEnvFile({ GEMINI_API_KEY: "two" }, dir);
  writeFileSync(join(dir, "env.json"), "{not json");
  expect(loadEnvFile(dir)).toEqual({ GEMINI_API_KEY: "two" });
  expect(existsSync(join(dir, "env.broken.json"))).toBe(true);
  const empty = home();
  writeFileSync(join(empty, "env.json"), JSON.stringify({ NOT_A_KEY: "x" }));
  expect(loadEnvFile(empty)).toEqual({});
  expect(readFileSync(join(empty, "env.json"), "utf8").trim()).toBe("{}");
});

test("an unknown key is refused and no value appears in the error", () => {
  const dir = home();
  let message = "";
  try {
    saveEnvFile({ NOT_A_KEY: "super-secret-value" }, dir);
  } catch (error) {
    message = String(error);
  }
  expect(message).toContain("NOT_A_KEY");
  expect(message).not.toContain("super-secret-value");
});

test("the workspace root comes from env.json when the shell has no value", async () => {
  const dir = home();
  saveEnvFile({ HOMEAGENT_WORKSPACE: "/tmp/ws-from-file" }, dir);
  const { workspaceRoot } = await import("../src/config");
  expect(workspaceRoot({ HOMEAGENT_HOME: dir })).toBe("/tmp/ws-from-file");
  expect(workspaceRoot({ HOMEAGENT_HOME: dir, HOMEAGENT_WORKSPACE: "/tmp/ws-shell" })).toBe("/tmp/ws-shell");
});
