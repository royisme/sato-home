// Purpose: home_read and home_write enforce the allowlist, refuse symlinks and keys, and write config.json atomically with backups.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { outputText } from "./conversation-fixture";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defaultConfig, type AppConfig } from "../config/schema";
import { protectedConfigChange } from "./protected-config";
import { homeDir, loadConfig, saveConfig } from "../config/store";
import { createHomeTools } from "./home-tools";

const preloadHome = homeDir();
let testHome: string;
const [read, write] = createHomeTools();
const api = {} as ToolExecutionApi;
const homeRead = async (file: string) => outputText(await read.execute({ file }, api, BACKGROUND_CONTEXT));
const homeWrite = async (file: string, content: string) =>
  outputText(await write.execute({ file, content }, api, BACKGROUND_CONTEXT));
const path = (file: string) => join(testHome, file);

beforeEach(() => {
  expect(preloadHome).toContain("homeagent-test-");
  mkdirSync(preloadHome, { recursive: true });
  testHome = mkdtempSync(join(preloadHome, "home-tools-"));
  process.env.HOMEAGENT_HOME = testHome;
});
afterEach(() => {
  process.env.HOMEAGENT_HOME = preloadHome;
  rmSync(testHome, { recursive: true, force: true });
});

test.each([
  ".env",
  "GEMINI.env",
  "CONFIG.JSON",
  "Config.json",
  "config.good.1.json",
  "config.good.",
  "starts.json",
  "last-exit.json",
  "notes.md",
  ".hidden",
])("a name off the allowlist is refused: %j", async (file) => {
  writeFileSync(path(file), "original");
  expect(await homeRead(file)).toContain("refused");
  expect(await homeWrite(file, "changed")).toContain("refused");
  expect(readFileSync(path(file), "utf8")).toBe("original");
});

test.each(["sub/config.json", "logs/gateway.log", "../config.json", "sub\\config.json", "cache/other.json.bak"])(
  "a path off the allowlist is refused: %j",
  async (file) => {
    expect(await homeRead(file)).toContain("refused");
    expect(await homeWrite(file, "changed")).toContain("refused");
    expect(readdirSync(testHome)).toEqual([]);
  },
);

test.each([".", "..", "name\n"])("a name that is not a plain file name is refused: %j", async (file) => {
  expect(await homeRead(file)).toContain("refused");
  expect(await homeWrite(file, "changed")).toContain("refused");
  expect(readdirSync(testHome)).toEqual([]);
});

test("the provider key file is refused as a file and as a symlink", async () => {
  const outside = join(preloadHome, `${testHome.split("/").at(-1)}-env`);
  writeFileSync(outside, "GEMINI_API_KEY=secret-value");
  try {
    writeFileSync(path(".env"), "GEMINI_API_KEY=secret-value");
    expect(await homeRead(".env")).toContain("refused");
    expect(await homeWrite(".env", "changed")).toContain("refused");
    expect(readFileSync(path(".env"), "utf8")).toBe("GEMINI_API_KEY=secret-value");
    rmSync(path(".env"));
    symlinkSync(outside, path(".env"));
    expect(await homeRead(".env")).toContain("refused");
    expect(await homeWrite(".env", "changed")).toContain("refused");
    expect(readFileSync(outside, "utf8")).toBe("GEMINI_API_KEY=secret-value");
  } finally {
    rmSync(outside, { force: true });
  }
});

test("the allowlisted names are read", async () => {
  const config = JSON.stringify({ task: { defaultModel: "test/model" } });
  writeFileSync(path("config.json"), config);
  writeFileSync(path("config.broken.json"), "broken");
  // config.json holds the owner's overrides only, so its view is the merged config (s-cfgov-1).
  const view = JSON.parse(await homeRead("config.json"));
  expect(view.task.defaultModel).toBe("test/model");
  expect(view.language).toBe("en");
  expect(view._explicit).toEqual(["task.defaultModel"]);
  expect(await homeRead("config.broken.json")).toBe("broken");
});

test("a missing allowlisted file answers not found", async () => {
  expect(await homeRead("config.broken.json")).toBe("not found");
});

test("read returns full content up to the cap, then marks truncation", async () => {
  const cap = 20_000;
  const content = "文".repeat(cap);
  writeFileSync(path("config.broken.json"), content);
  expect(await homeRead("config.broken.json")).toBe(content);
  writeFileSync(path("config.broken.json"), `${content}extra`);
  expect(await homeRead("config.broken.json")).toBe(`${content}\n[truncated at ${cap} characters]`);
});

test("config.broken.json is read-only", async () => {
  writeFileSync(path("config.broken.json"), "original");
  expect(await homeWrite("config.broken.json", "changed")).toContain("read-only");
  expect(readFileSync(path("config.broken.json"), "utf8")).toBe("original");
  expect(await homeRead("config.broken.json")).toBe("original");
});

test("a symlink is refused, the file it points at is untouched", async () => {
  const outside = join(preloadHome, `${testHome.split("/").at(-1)}-target`);
  writeFileSync(outside, "original");
  try {
    symlinkSync(outside, path("config.json"));
    expect(await homeRead("config.json")).toContain("no symlinks");
    expect(await homeWrite("config.json", "{}")).toContain("no symlinks");
    expect(readFileSync(outside, "utf8")).toBe("original");
  } finally {
    rmSync(outside, { force: true });
  }
});

test("a dangling symlink and a directory are refused", async () => {
  symlinkSync(path("missing"), path("config.json"));
  mkdirSync(path("config.broken.json"));
  for (const file of ["config.json", "config.broken.json"]) {
    expect(await homeRead(file)).toContain("refused");
    expect(await homeWrite(file, "changed")).toContain("refused");
  }
  expect(existsSync(path("missing"))).toBe(false);
});

test("a config directory that is a symlink is refused", async () => {
  const outside = join(preloadHome, `${testHome.split("/").at(-1)}-cache`);
  mkdirSync(outside);
  writeFileSync(join(outside, "other.json"), "other");
  try {
    symlinkSync(outside, path("cache"));
    expect(await homeRead("cache/other.json")).toContain("refused");
    expect(await homeWrite("cache/other.json", "changed")).toContain("refused");
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});

test.each([
  { content: "{bad json", issue: "unreadable JSON" },
  { content: JSON.stringify({ voice: { stt: { provider: "google", model: 3 } } }), issue: "voice.stt.model" },
])("invalid config returns $issue and writes nothing", async ({ content, issue }) => {
  expect(await homeWrite("config.json", content)).toContain(issue);
  expect(readdirSync(testHome)).toEqual([]);
  const original = "{}";
  writeFileSync(path("config.json"), original);
  expect(await homeWrite("config.json", content)).toContain(issue);
  expect(readFileSync(path("config.json"), "utf8")).toBe(original);
  expect(readdirSync(testHome)).toEqual(["config.json"]);
});

test("valid config uses the save path, keeps backups and loads without repair", async () => {
  const before = saveConfig({});
  // Any id other than the default; the task model may be one off the allowlist (r-money-5).
  const model = before.task.defaultModel === "google/gemini-3.5-flash" ? "google/gemini-3.5-flash-lite" : "google/gemini-3.5-flash";
  const content = { ...before, task: { ...before.task, defaultModel: model } };
  expect(await homeWrite("config.json", JSON.stringify(content))).toBe("written: config.json");
  expect(loadConfig()).toEqual({ config: content });
  // The file and its backups hold the owner's overrides only (s-cfgov-1).
  const overrides = { task: { defaultModel: model } };
  expect(JSON.parse(readFileSync(path("config.json"), "utf8"))).toEqual(overrides);
  const backups = readdirSync(path("backups")).sort();
  expect(backups).toHaveLength(2);
  expect(JSON.parse(readFileSync(join(path("backups"), backups[0]!), "utf8"))).toEqual({});
  expect(JSON.parse(readFileSync(join(path("backups"), backups[1]!), "utf8"))).toEqual(overrides);
  expect(statSync(path("config.json")).mode & 0o777).toBe(0o600);
  expect(readdirSync(testHome).filter((name) => name.endsWith(".tmp"))).toEqual([]);
});

test("the controller reads config.broken.json after a repaired start, then fixes config", async () => {
  const broken = JSON.stringify({ voice: { stt: { model: 3 } } });
  writeFileSync(path("config.json"), broken);
  expect(loadConfig().repaired?.path).toBe(path("config.broken.json"));
  expect(await homeRead("config.broken.json")).toBe(broken);
  const fixed = defaultConfig();
  fixed.task.defaultModel = "test/repaired";
  expect(await homeWrite("config.json", JSON.stringify(fixed))).toBe("written: config.json");
  expect(loadConfig()).toEqual({ config: fixed });
  expect(await homeRead("config.broken.json")).toBe(broken);
});

// Config files contain no secrets. The real keys stay in ~/.homeagent/env.json, off the allowlist.
test("config.json returns a key-like field verbatim", async () => {
  const content = JSON.stringify({ GEMINI_API_KEY: "not-a-secret", task: { defaultModel: "test/model" } });
  writeFileSync(path("config.json"), content);
  const view = await homeRead("config.json");
  expect(view).toContain('"GEMINI_API_KEY": "not-a-secret"');
  expect(JSON.parse(view)._explicit).toEqual(["GEMINI_API_KEY", "task.defaultModel"]);
});

// The file holds the owner's overrides only (s-cfgov-1), so a write of those overrides alone is
// accepted: the defaults fill in what the write leaves out.
test("a write of the owner's overrides alone is accepted and stored as a diff", async () => {
  expect(await homeWrite("config.json", JSON.stringify({ task: { defaultModel: "test/model" } }))).toBe("written: config.json");
  expect(loadConfig().config.task.defaultModel).toBe("test/model");
  expect(loadConfig().config.voice.tts.model).toBe(defaultConfig().voice.tts.model);
  expect(JSON.parse(readFileSync(path("config.json"), "utf8"))).toEqual({ task: { defaultModel: "test/model" } });
});

test.each<{ field: string; change: (config: AppConfig) => void }>([
  { field: "task.allowlist", change: (c) => { c.task.allowlist = ["magpie/other"]; } },
  { field: "controller.allowlist", change: (c) => { c.controller.allowlist = ["other"]; } },
  { field: "roles.vision.allowlist", change: (c) => { c.roles.vision.allowlist = ["magpie/other"]; } },
  { field: "executor.sandbox", change: (c) => { c.executor.sandbox = "srt"; } },
])("home_write refuses $field without changing the file or backups", async ({ field, change }) => {
  const after = structuredClone(saveConfig({}));
  const original = readFileSync(path("config.json"));
  const backups = readdirSync(path("backups"));
  change(after);
  expect(await homeWrite("config.json", JSON.stringify(after))).toBe(
    `refused: ${field} is owner-only; set it with scripts/homeagent config set`,
  );
  expect(readFileSync(path("config.json"))).toEqual(original);
  expect(readdirSync(path("backups"))).toEqual(backups);
});

test("the first protected change is named", async () => {
  const after = structuredClone(saveConfig({}));
  after.executor.sandbox = "srt";
  after.task.allowlist = [];
  expect(await homeWrite("config.json", JSON.stringify(after))).toContain("refused: task.allowlist");
});

test("the controller cannot loosen what may allow a gray-zone action (s-rev-1)", () => {
  const before = structuredClone(defaultConfig());
  expect(protectedConfigChange(before, { ...before, reviewer: { ...before.reviewer, maxPerTask: 99 } })).toBe("reviewer.maxPerTask");
  expect(protectedConfigChange(before, { ...before, reviewer: { ...before.reviewer, models: ["magpie/group/deepseek-flash"] } })).toBe("reviewer.models");
});

test("where a provider key may be typed is the owner's switch: keys.page and keys.telegram are off by default and protected (k-provstore-1)", async () => {
  const before = structuredClone(defaultConfig());
  expect(before.keys).toEqual({ page: false, telegram: false });
  expect(protectedConfigChange(before, { ...before, keys: { ...before.keys, page: true } })).toBe("keys.page");
  expect(protectedConfigChange(before, { ...before, keys: { ...before.keys, telegram: true } })).toBe("keys.telegram");
  const after = structuredClone(saveConfig({}));
  after.keys.page = true;
  expect(await homeWrite("config.json", JSON.stringify(after))).toBe("refused: keys.page is owner-only; set it with scripts/homeagent config set");
  expect(loadConfig().config.keys.page).toBe(false);
});

test("the language can change while protected values stay the same", async () => {
  const before = saveConfig({});
  const after = structuredClone(before);
  after.language = "zh";
  expect(await homeWrite("config.json", JSON.stringify(after))).toBe("written: config.json");
  expect(loadConfig().config).toEqual(after);
});

test("config.broken.json returns a key-like field verbatim", async () => {
  const content = JSON.stringify({ GEMINI_API_KEY: "not-a-secret", task: { defaultModel: "test/model" } });
  writeFileSync(path("config.broken.json"), content);
  expect(await homeRead("config.broken.json")).toBe(content);
});
