// Purpose: the config store reads, saves and repairs `~/.homeagent/config.json` — the schema
// defaults, the overrides, a removed key and the repair line. Caller: `bun test`.

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repairNote } from "../src/config/repair";
import { ConfigSchema, defaultConfig, firstIssuePath } from "../src/config/schema";
import { homeDir, loadConfig, saveConfig, unsetConfig, writeAtomic } from "../src/config/store";
import { repairTelegramLine } from "../src/ops/lifecycle";
import { config } from "../src/config";
import { DISTRIBUTION } from "../src/config/distribution";

const tempEnv = () => ({ HOMEAGENT_HOME: join(mkdtempSync(join(tmpdir(), "ha-cfg-")), "home") });
const file = (env: { HOMEAGENT_HOME: string }, ...parts: string[]) => join(env.HOMEAGENT_HOME, ...parts);

describe("schema", () => {
  test("accepts an empty object and fills the defaults", () => {
    const parsed = ConfigSchema.parse({});
    expect(parsed.controller.llm.model).toBe("gemini-3.5-flash-lite");
    expect(parsed.voice.tts.model).toBe("s2.1-pro-free");
    expect(parsed.task.allowlist).toContain(parsed.task.defaultModel);
  });
  test("rejects a wrong type and names the path", () => {
    const parsed = ConfigSchema.safeParse({ voice: { stt: { provider: "google", model: 3 } } });
    expect(parsed.success).toBe(false);
    if (!parsed.success) expect(firstIssuePath(parsed.error)).toBe("voice.stt.model");
  });
  test("the language is English unless the owner's own file says otherwise (s-i18n-tg)", () => {
    expect(ConfigSchema.parse({}).language).toBe("en");
    expect(ConfigSchema.parse({ language: "zh" }).language).toBe("zh");
    expect(ConfigSchema.safeParse({ language: "fr" }).success).toBe(false);
    // The runtime config reads the persisted one; a fresh home has no file, so it is English.
    expect(config.language).toBe("en");
  });
  test("config.ts reads the defaults of a fresh home", () => {
    expect(config.providers.llm.model).toBe(defaultConfig().controller.llm.model);
  });
  test("a local provider loads as the provider's own name, is not repaired and is written back on the next save (k-localname-1)", () => {
    const env = tempEnv();
    mkdirSync(env.HOMEAGENT_HOME, { recursive: true });
    const raw = {
      voice: {
        stt: { provider: "cohere-local", model: "cohere-transcribe-2.0" },
        tts: { provider: "breeze-local", model: "breeze-tts-2-q3-q4-offloadte" },
      },
    };
    writeFileSync(file(env, "config.json"), JSON.stringify(raw));
    const loaded = loadConfig(env);
    expect(loaded.repaired).toBeUndefined();
    expect(loaded.config.voice.stt).toEqual({ provider: "cohere-local", model: "cohere-local" });
    expect(loaded.config.voice.tts).toEqual({ provider: "breeze-local", model: "breeze-local" });
    expect(JSON.parse(readFileSync(file(env, "config.json"), "utf8"))).toEqual(raw);
    saveConfig({ language: "zh" }, env);
    const saved = JSON.parse(readFileSync(file(env, "config.json"), "utf8"));
    expect(saved.voice.stt).toEqual({ provider: "cohere-local", model: "cohere-local" });
    expect(saved.voice.tts).toEqual({ provider: "breeze-local", model: "breeze-local" });
  });
  test("other provider pairs stay as stored, and voice.sttBatchModel defaults to gemini-3.8-flash and refuses / (k-localname-1)", () => {
    for (const pair of [
      { provider: "omnivoice", model: "omnivoice" },
      { provider: "elevenlabs", model: "scribe_v3_live" },
      { provider: "fish", model: "s2.1-pro-free" },
      { provider: "google", model: "gemini-3.5-transcribe-live" },
    ]) expect(ConfigSchema.parse({ voice: { tts: pair } }).voice.tts).toEqual(pair);
    expect(ConfigSchema.parse({}).voice.sttBatchModel).toBe("gemini-3.8-flash");
    expect(ConfigSchema.safeParse({ voice: { sttBatchModel: "gemini/3.8" } }).success).toBe(false);
  });
});

describe("executor sandbox", () => {
  test("defaults to off (the host, s-open-1) and the distribution's provider allowlist", () => {
    expect(defaultConfig().executor).toEqual({
      sandbox: "off", allowedDomains: DISTRIBUTION.defaults.allowedDomains, hardStops: [],
    });
    expect(ConfigSchema.safeParse({ executor: { sandbox: "unknown" } }).success).toBe(false);
  });
  test("store preserves srt and a custom domain list across reloads", () => {
    const env = tempEnv();
    saveConfig({ executor: { sandbox: "srt", allowedDomains: ["provider.example"] } }, env);
    expect(loadConfig(env).config.executor).toEqual({ sandbox: "srt", allowedDomains: ["provider.example"], hardStops: [] });
  });
});

describe("store", () => {
  test("HOMEAGENT_HOME overrides the directory", () => {
    expect(homeDir({ HOMEAGENT_HOME: "/x/y" })).toBe("/x/y");
    expect(homeDir({})).toMatch(/\.homeagent$/);
  });
  test("a missing file is created from the defaults, mode 600", () => {
    const env = tempEnv();
    const { config: loaded, repaired } = loadConfig(env);
    expect(repaired).toBeUndefined();
    expect(loaded).toEqual(defaultConfig());
    expect(statSync(file(env, "config.json")).mode & 0o777).toBe(0o600);
  });
  test("a restart uses the persisted file", () => {
    const env = tempEnv();
    saveConfig({ task: { defaultModel: "m/x" } }, env);
    expect(loadConfig(env).config.task.defaultModel).toBe("m/x");
  });
  test("a persisted language is read back (s-i18n-tg)", () => {
    const env = tempEnv();
    saveConfig({ language: "zh" }, env);
    expect(loadConfig(env).config.language).toBe("zh");
  });
  test("save writes atomically (no temp left), validates, and keeps 5 backups", () => {
    const env = tempEnv();
    for (let i = 1; i <= 7; i++) saveConfig({ task: { defaultModel: `m/${i}` } }, env);
    expect(readdirSync(env.HOMEAGENT_HOME).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect(readdirSync(file(env, "backups")).sort()).toEqual([3, 4, 5, 6, 7].map((n) => `config-${n}.json`));
    const before = readFileSync(file(env, "config.json"), "utf8");
    expect(() => saveConfig({ voice: { stt: { model: 5 } } }, env)).toThrow();
    expect(readFileSync(file(env, "config.json"), "utf8")).toBe(before);
  });
  test("a corrupt file restores the newest valid backup and keeps the broken file", () => {
    const env = tempEnv();
    saveConfig({ task: { defaultModel: "m/1" } }, env);
    saveConfig({ task: { defaultModel: "m/2" } }, env);
    writeFileSync(file(env, "backups", "config-3.json"), "{nope");
    writeFileSync(file(env, "config.json"), '{"voice": 1}');
    const { config: loaded, repaired } = loadConfig(env);
    expect(loaded.task.defaultModel).toBe("m/2");
    expect(repaired).toEqual({ from: "backup", path: file(env, "config.broken.json"), issue: "voice" });
    expect(readFileSync(file(env, "config.broken.json"), "utf8")).toBe('{"voice": 1}');
    expect(loadConfig(env).repaired).toBeUndefined();
  });
  test("no valid backup gives the defaults", () => {
    const env = tempEnv();
    mkdirSync(env.HOMEAGENT_HOME, { recursive: true });
    writeFileSync(file(env, "config.json"), "not json");
    const { config: loaded, repaired } = loadConfig(env);
    expect(loaded).toEqual(defaultConfig());
    expect(repaired?.from).toBe("defaults");
  });
});

describe("overrides (s-cfgov-1)", () => {
  test("the file holds the owner's overrides only; the defaults fill in the rest", () => {
    const env = tempEnv();
    saveConfig({ task: { defaultModel: "m/own" } }, env);
    expect(JSON.parse(readFileSync(file(env, "config.json"), "utf8"))).toEqual({ task: { defaultModel: "m/own" } });
    const loaded = loadConfig(env).config;
    expect(loaded.task.defaultModel).toBe("m/own");
    // A default the owner never set is not frozen in the file: it comes from the schema.
    expect(loaded.voice.tts.model).toBe(defaultConfig().voice.tts.model);
    expect(JSON.parse(readFileSync(file(env, "config.json"), "utf8")).voice).toBeUndefined();
  });
  test("a file in the old shape (the whole config) loads unchanged and is written as a diff", () => {
    const env = tempEnv();
    mkdirSync(env.HOMEAGENT_HOME, { recursive: true });
    const full = { ...defaultConfig(), task: { ...defaultConfig().task, defaultModel: "m/old" } };
    writeFileSync(file(env, "config.json"), JSON.stringify(full));
    const { config: loaded, repaired } = loadConfig(env);
    expect(repaired).toBeUndefined();
    expect(loaded).toEqual(full);
    saveConfig({ language: "zh" }, env);
    expect(JSON.parse(readFileSync(file(env, "config.json"), "utf8"))).toEqual({
      language: "zh",
      task: { defaultModel: "m/old" },
    });
    expect(loadConfig(env).config.task.defaultModel).toBe("m/old");
  });
  test("unset drops the override, so the default applies again", () => {
    const env = tempEnv();
    saveConfig({ task: { defaultModel: "m/own" }, language: "zh" }, env);
    const merged = unsetConfig("task.defaultModel", env);
    expect(merged.task.defaultModel).toBe(defaultConfig().task.defaultModel);
    expect(merged.language).toBe("zh");
    expect(JSON.parse(readFileSync(file(env, "config.json"), "utf8"))).toEqual({ language: "zh" });
  });
});

describe("removed keys (r-home-1)", () => {
  test("a file that still has projects and worktrees loads and ignores them", () => {
    const env = tempEnv();
    mkdirSync(env.HOMEAGENT_HOME, { recursive: true });
    writeFileSync(join(env.HOMEAGENT_HOME, "config.json"), JSON.stringify({
      language: "zh",
      projects: [{ id: "workspace", aliases: ["workspace"], path: "/tmp/w", isolation: "worktree", check: "bun test" }],
      worktrees: { reclaimDays: 7 },
    }));
    const loaded = loadConfig(env).config;
    expect(loaded.language).toBe("zh");
    expect(loaded).not.toHaveProperty("projects");
    expect(loaded).not.toHaveProperty("worktrees");
  });
  test("a file that still has controller.router loads with no repair, and controller.strong is read", () => {
    const env = tempEnv();
    mkdirSync(env.HOMEAGENT_HOME, { recursive: true });
    writeFileSync(join(env.HOMEAGENT_HOME, "config.json"), JSON.stringify({
      controller: {
        router: { provider: "magpie", model: "auto/gpt-6.1-sol" },
        strong: { provider: "magpie", model: "auto/gpt-6.1-sol", thinking: "high" },
      },
    }));
    const { config: loaded, repaired } = loadConfig(env);
    // A key the schema no longer has is ignored, never a reason for safe mode (r-judge-1).
    expect(repaired).toBeUndefined();
    expect(loaded.controller).not.toHaveProperty("router");
    expect(loaded.controller.strong).toEqual({ provider: "magpie", model: "auto/gpt-6.1-sol", thinking: "high" });
  });
  test("a file with the old voice mind loads without repair and takes the distribution's mouth switch (k-mouthswitch-1)", () => {
    const env = tempEnv();
    mkdirSync(env.HOMEAGENT_HOME, { recursive: true });
    const llm = { provider: "magpie", model: "group/example", thinking: "minimal" };
    const mouth = { provider: "google", model: "gemini-3.5-flash" };
    const voice = { provider: "magpie", model: "group/old", thinking: "low", oneMind: false };
    writeFileSync(file(env, "config.json"), JSON.stringify({ controller: { llm, mouth, voice } }));
    const { config: loaded, repaired } = loadConfig(env);
    expect(repaired).toBeUndefined();
    expect(loaded.controller.llm).toEqual(llm);
    expect(loaded.controller.mouth).toMatchObject({ ...mouth, enabled: DISTRIBUTION.defaults.mouth.enabled });
    expect(loaded.controller).not.toHaveProperty("voice");
  });
});

describe("repair lines", () => {
  const repaired = { from: "defaults" as const, path: "/h/config.broken.json", issue: "voice.stt.model" };
  test("the Telegram line names the zod path in one language and no content", () => {
    const zh = repairTelegramLine(repaired, "zh");
    expect(zh).toContain("配置文件无效(voice.stt.model)");
    expect(zh).not.toContain("Config file invalid");
    const en = repairTelegramLine(repaired, "en");
    expect(en).toContain("Config file invalid (voice.stt.model)");
    expect(en).not.toContain("配置文件无效");
  });
  test("the controller note is one line pointing at the files", () => {
    const note = repairNote(repaired);
    expect(note).not.toContain("\n");
    expect(note).toContain("~/.homeagent");
  });
  test("the test run never uses the real home", () => {
    expect(homeDir()).toContain("homeagent-test-");
  });
});

describe("writeAtomic", () => {
  // Purpose: a failed rename removes the call's temporary file before rethrowing (k-atomicwrite-1).
  test("a failed rename leaves no temp file", () => {
    const dir = mkdtempSync(join(tmpdir(), "ha-atomic-"));
    const target = join(dir, "target");
    mkdirSync(target);
    writeFileSync(join(target, "inside"), "keep");
    expect(() => writeAtomic(target, "x")).toThrow();
    expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  // Purpose: two processes replacing one file at once each use their own temp file and both finish (k-atomicwrite-1).
  test("two processes replacing one file at once both finish", async () => {
    const ROOT = join(import.meta.dir, "../../..");
    const STORE = join(import.meta.dir, "../src/config/store.ts");
    const dir = mkdtempSync(join(tmpdir(), "ha-atomic-"));
    const target = join(dir, "shared.json");
    const texts = ["a".repeat(1024), "b".repeat(1024)] as const;
    const children = texts.map((text) => {
      const script = `const { writeAtomic } = await import(${JSON.stringify(STORE)}); for (let i = 0; i < 2000; i++) writeAtomic(${JSON.stringify(target)}, ${JSON.stringify(text)});`;
      return Bun.spawn([process.execPath, "-e", script], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
    });
    expect(await Promise.all(children.map((child) => child.exited))).toEqual([0, 0]);
    expect(texts).toContain(readFileSync(target, "utf8") as typeof texts[number]);
    expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  }, 20_000);
});
