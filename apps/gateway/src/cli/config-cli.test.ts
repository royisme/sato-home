// Proves config CLI defaults, formatting, write confirmation, validation and usage errors, and the default STT order.
import { beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CliIo } from "./config-cli";
import { runCli } from "./main";
import { defaultConfig } from "../config/schema";
import { loadConfig } from "../config/store";
import { sttOrder } from "../voice/speech";

let home = "";
const env = () => ({ HOMEAGENT_HOME: home });
const file = () => join(home, "config.json");
const run = (argv: string[], ioArg: CliIo, e: Record<string, string | undefined> = env()) =>
  runCli(["config", ...argv], ioArg, { env: e, root: "." });

/** Io fakes plus the captured lines; `answers` are the confirm replies, in order. */
function io(answers: boolean[] = []): { io: CliIo; out: string[]; err: string[]; questions: string[] } {
  const [out, err, questions] = [[] as string[], [] as string[], [] as string[]];
  return {
    io: {
      out: (line) => void out.push(line),
      err: (line) => void err.push(line),
      confirm: async (question) => {
        questions.push(question);
        return answers[questions.length - 1] ?? false;
      },
    },
    out,
    err,
    questions,
  };
}

/** The values a `config list` field printed: the first follows its path, the rest sit in its column. */
function values(out: string[], path: string): string[] {
  const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const at = out.findIndex((line) => new RegExp(`^ {2}${escaped} {2,}\\S`).test(line));
  if (at < 0) return [];
  const first = /^ {2}\S+ {2,}(.*)$/.exec(out[at]!)?.[1] ?? "";
  const rest: string[] = [];
  for (const line of out.slice(at + 1)) {
    if (!/^ {3,}\S/.test(line)) break;
    rest.push(line.trimStart());
  }
  return [first, ...rest];
}

beforeEach(() => {
  home = join(mkdtempSync(join(tmpdir(), "config-cli-")), "home");
  loadConfig(env()); // creates config.json from the defaults, as the gateway would
  return () => rmSync(home, { recursive: true, force: true });
});

test("list prints every group header once and its fields under it", async () => {
  const t = io();
  expect(await run(["list"], t.io)).toBe(0);
  expect(t.err).toEqual([]);
  const headers = t.out.filter((line) => !line.startsWith(" "));
  expect(headers).toEqual(["general", "voice", "controller", "task", "roles", "env (env.json; a shell variable wins)"]);
  expect(t.out.every((line) => !line.startsWith("# ") && !line.includes(" = "))).toBe(true);
  // Every line between a header and the next one belongs to it.
  const at = (header: string) => t.out.indexOf(header);
  const first = t.out.slice(at("voice") + 1, at("controller"));
  expect(first.length).toBe(6);
  expect(first.every((line) => line.startsWith("  voice."))).toBe(true);
  expect(values(t.out, "language")).toEqual(["en"]);
  expect(values(t.out, "voice.stt.provider")).toEqual(["elevenlabs"]);
  expect(values(t.out, "reviewer.maxPerTask")).toEqual(["10"]);
  expect(values(t.out, "executor.sandbox")).toEqual(["off"]);
});

test("no object line is printed, only leaves", async () => {
  const t = io();
  await run(["list"], t.io);
  for (const object of ["voice", "controller", "roles", "task", "executor"]) {
    expect(t.out.some((line) => new RegExp(`^ {2}${object} {2,}`).test(line))).toBe(false);
  }
  expect(t.out.some((line) => line.includes("[]"))).toBe(false); // a meta `x[].field` path is skipped
  expect(t.out.some((line) => line.includes("{"))).toBe(false);
  expect(values(t.out, "voice.stt.model")).toEqual(["scribe_v3_live"]); // a string, no JSON quotes
});

test("an array of scalars prints one item per line, in the value column", async () => {
  // Two items, whatever the distribution's default list holds (k-public-export-1).
  writeFileSync(file(), JSON.stringify({ task: { allowlist: ["magpie/minimax-cn/MiniMax-M3", "magpie/auto/gpt-6.1-sol"] } }));
  const t = io();
  await run(["list"], t.io);
  expect(values(t.out, "task.allowlist")).toEqual(["magpie/minimax-cn/MiniMax-M3", "magpie/auto/gpt-6.1-sol"]);
  const line = t.out.find((entry) => entry.startsWith("  task.allowlist"))!;
  const next = t.out[t.out.indexOf(line) + 1]!;
  expect(next.indexOf("magpie/auto/gpt-6.1-sol")).toBe(line.indexOf("magpie/minimax-cn/MiniMax-M3"));
});

test("an array of objects prints one line per item field, one item per line", async () => {
  const t = io();
  await run(["list"], t.io);
  expect(values(t.out, "executor.hardStops")).toEqual(["none"]); // an empty array

  const added = io();
  expect(await run(["hardstop", "--", "^git push$"], added.io)).toBe(0);
  expect(await run(["list"], added.io)).toBe(0);
  expect(values(added.out, "executor.hardStops[0].pattern")).toEqual(["^git push$"]);
  expect(values(added.out, "executor.hardStops[0].decision")).toEqual(["ask"]);
});

test("a pipe gets no colour codes", async () => {
  const t = io();
  await run(["list"], t.io);
  expect(t.out.some((line) => line.includes("\u001b["))).toBe(false);
});

test("list with a group prints that group alone in the same format; an unknown group exits 1", async () => {
  const t = io();
  expect(await run(["list", "voice"], t.io)).toBe(0);
  expect(t.out).toEqual([
    "voice",
    "  voice.stt.provider   elevenlabs",
    "  voice.stt.model      scribe_v3_live",
    "  voice.tts.provider   fish",
    "  voice.tts.model      s2.1-pro-free",
    "  voice.sttBatchModel  gemini-3.8-flash",
    "  voice.waitLineMs     1500",
  ]);

  const bad = io();
  expect(await run(["list", "nope"], bad.io)).toBe(1);
  expect(bad.err).toEqual(["unknown group: nope (one of general, voice, controller, task, roles)"]);
});

test("loading a config with no voice.stt keeps ElevenLabs first for streaming and recordings", () => {
  writeFileSync(file(), JSON.stringify({ voice: { tts: { provider: "elevenlabs", model: "eleven_v4_turbo" } } }));
  const { stt } = loadConfig(env()).config.voice;
  expect(stt).toEqual({ provider: "elevenlabs", model: "scribe_v3_live" });
  expect(sttOrder(stt.provider)).toEqual({ stt: ["ElevenLabs", "Gemini"], transcribe: ["ElevenLabs", "Gemini"] });
});

test("get prints one field as JSON, array items across the items; unknown paths are refused", async () => {
  const t = io();
  expect(await run(["get", "language"], t.io)).toBe(0);
  expect(t.out.at(-1)).toBe('"en"');
  expect(await run(["get", "executor.hardStops[].pattern"], t.io)).toBe(0);
  expect(JSON.parse(t.out.at(-1)!)).toEqual([]);

  expect(await run(["get", "nope"], t.io)).toBe(1);
  expect(t.err).toEqual(["unknown config path: nope"]);
  expect(await run(["get"], t.io)).toBe(1);
  expect(t.err[1]).toMatch(/^error:/);
});

test("set writes a normal field through saveConfig without any question", async () => {
  const t = io();
  expect(await run(["set", "language", "zh"], t.io)).toBe(0);
  expect(t.questions).toEqual([]);
  expect(t.out.at(-1)).toBe("set language");
  expect(JSON.parse(readFileSync(file(), "utf8")).language).toBe("zh");
  expect(await run(["set", "voice.stt.provider", "openai"], t.io)).toBe(0);
  expect(t.questions).toEqual([]);
  expect(loadConfig(env()).config.voice.stt.provider).toBe("openai");
  expect(await run(["set", "voice.stt.provider", "cohere-local"], t.io)).toBe(0);
  expect(loadConfig(env()).config.voice.stt).toEqual({ provider: "cohere-local", model: "cohere-local" });
});

test("a security field asks confirm, 'n' keeps the file, 'y' writes, and --yes skips the question", async () => {
  const before = readFileSync(file(), "utf8");
  const t = io(); // no answers: the confirm reply is "n"
  expect(await run(["set", "executor.allowedDomains", '["github.com"]'], t.io)).toBe(0);
  expect(t.out).toEqual([`executor.allowedDomains: ${JSON.stringify(defaultConfig().executor.allowedDomains)} -> ["github.com"]`, "not changed"]);
  expect(t.questions).toEqual(["security risk — set executor.allowedDomains?"]);
  expect(readFileSync(file(), "utf8")).toBe(before);

  const yes = io([true]);
  expect(await run(["set", "executor.allowedDomains", '["github.com"]'], yes.io)).toBe(0);
  expect(loadConfig(env()).config.executor.allowedDomains).toEqual(["github.com"]);

  const skip = io();
  expect(await run(["set", "executor.sandbox", "off", "--yes"], skip.io)).toBe(0);
  expect(skip.questions).toEqual([]);
  expect(loadConfig(env()).config.executor.sandbox).toBe("off");
});

test("a JSON array value sets an allowlist in one write", async () => {
  const t = io();
  expect(await run(["set", "task.allowlist", '["magpie/group/deepseek-flash"]', "--yes"], t.io)).toBe(0);
  expect(loadConfig(env()).config.task.allowlist).toEqual(["magpie/group/deepseek-flash"]);
});

test("a ZodError reports the zod path and leaves the file unchanged", async () => {
  const before = readFileSync(file(), "utf8");
  const t = io();
  expect(await run(["set", "language", "bogus", "--yes"], t.io)).toBe(1);
  expect(t.err).toEqual(["invalid value for language: language"]);
  expect(readFileSync(file(), "utf8")).toBe(before);

  const nested = io();
  expect(await run(["set", "voice.stt.provider", "{}", "--yes"], nested.io)).toBe(1);
  expect(nested.err).toEqual(["invalid value for voice.stt.provider: voice.stt.provider"]);
  expect(readFileSync(file(), "utf8")).toBe(before);
});

test("unset drops the override, so the default applies again (s-cfgov-1)", async () => {
  const t = io();
  expect(await run(["set", "language", "zh"], t.io)).toBe(0);
  expect(loadConfig(env()).config.language).toBe("zh");
  expect(JSON.parse(readFileSync(file(), "utf8"))).toEqual({ language: "zh" });

  const u = io();
  expect(await run(["unset", "language"], u.io)).toBe(0);
  expect(u.out.at(-1)).toBe("unset language");
  expect(loadConfig(env()).config.language).toBe(defaultConfig().language);
  expect(JSON.parse(readFileSync(file(), "utf8"))).toEqual({});
});

test("unset drops an optional key with no default back to unset (task.canaryModel)", async () => {
  expect(defaultConfig().task.canaryModel).toBeUndefined();
  const t = io();
  expect(await run(["set", "task.canaryModel", "custom/canary-model"], t.io)).toBe(0);
  expect(loadConfig(env()).config.task.canaryModel).toBe("custom/canary-model");
  expect(JSON.parse(readFileSync(file(), "utf8"))).toEqual({ task: { canaryModel: "custom/canary-model" } });

  const u = io();
  expect(await run(["unset", "task.canaryModel"], u.io)).toBe(0);
  expect(u.out.at(-1)).toBe("unset task.canaryModel");
  expect(loadConfig(env()).config.task.canaryModel).toBeUndefined();
  expect(JSON.parse(readFileSync(file(), "utf8"))).toEqual({});
});

test("unset of a nested path drops that leaf only, and an unknown path exits 1", async () => {
  const t = io();
  expect(await run(["set", "task.defaultModel", "m/own"], t.io)).toBe(0);
  expect(await run(["set", "language", "zh"], t.io)).toBe(0);
  expect(await run(["unset", "task.defaultModel"], t.io)).toBe(0);
  expect(loadConfig(env()).config.task.defaultModel).toBe(defaultConfig().task.defaultModel);
  expect(loadConfig(env()).config.language).toBe("zh");

  const bad = io();
  expect(await run(["unset", "nope"], bad.io)).toBe(1);
  expect(bad.err).toEqual(["unknown config path: nope"]);
  expect(await run(["unset"], bad.io)).toBe(1);
  expect(bad.err[1]).toMatch(/^error:/);
  expect(await run(["unset", "executor.hardStops[].pattern"], bad.io)).toBe(1);
});

test("usage errors: unknown path, array-item path, missing value, missing subcommand exit 1", async () => {
  const before = readFileSync(file(), "utf8");
  const t = io();
  expect(await run(["set", "nope", "x"], t.io)).toBe(1);
  expect(await run(["set", "executor.hardStops[].pattern", "/tmp"], t.io)).toBe(1);
  expect(await run(["set", "language"], t.io)).toBe(1);
  expect(t.err).toEqual([
    "unknown config path: nope",
    "array items are not settable one by one; set executor.hardStops to a JSON array",
    "error: missing value for language",
  ]);
  const bare = io();
  expect(await run([], bare.io)).toBe(1);
  expect(bare.err[0]).toContain("Usage: homeagent config");
  expect(readFileSync(file(), "utf8")).toBe(before);
});

test("config hardstop adds an ask rule, --deny a deny rule, and a broken regex writes nothing", async () => {
  const t = io();
  expect(await run(["hardstop", "--", "bun add ("], t.io)).toBe(1);
  expect(t.err[0]).toContain("invalid pattern");
  expect(JSON.parse(readFileSync(file(), "utf8")).executor).toBeUndefined();

  expect(await run(["hardstop", "bun add evil"], t.io)).toBe(0);
  expect(await run(["hardstop", "--deny", "--", "^git push$"], t.io)).toBe(0);
  expect(loadConfig(env()).config.executor.hardStops).toEqual([
    { pattern: "bun add evil", decision: "ask" },
    { pattern: "^git push$", decision: "deny" },
  ]);
  expect(t.out).toEqual([
    "hard stop added: ask bun add evil",
    "hard stop added: deny ^git push$",
  ]);

  const again = io();
  expect(await run(["hardstop", "--", "bun add evil"], again.io)).toBe(0);
  expect(again.out).toEqual(["hard stop already set: ask bun add evil"]);
  const missing = io();
  expect(await run(["hardstop"], missing.io)).toBe(1);
  expect(missing.err[0]).toMatch(/^error:/);

  const words = io();
  expect(await run(["hardstop", "--", "git", "push", "--force"], words.io)).toBe(0);
  expect(words.out).toEqual(["hard stop added: ask git push --force"]);

  const trimmed = io();
  expect(await run(["hardstop", "--deny", "--", " ^git  push$ "], trimmed.io)).toBe(0);
  expect(loadConfig(env()).config.executor.hardStops.at(-1)).toEqual({ pattern: "^git  push$", decision: "deny" });
});

test("config domains adds a standing host once and refuses a URL", async () => {
  const t = io();
  expect(await run(["domains", "--", "https://example.com"], t.io)).toBe(1);
  expect(t.err[0]).toMatch(/^error:/);
  expect(await run(["domains", "example.com"], t.io)).toBe(0);
  expect(await run(["domains", "--", "example.com"], t.io)).toBe(0);
  expect(loadConfig(env()).config.executor.allowedDomains).toContain("example.com");
  expect(loadConfig(env()).config.executor.allowedDomains.filter((domain) => domain === "example.com")).toHaveLength(1);
  expect(t.out).toEqual(["domain allowed: example.com", "domain already allowed: example.com"]);
  const missing = io();
  expect(await run(["domains"], missing.io)).toBe(1);
  expect(missing.err[0]).toMatch(/^error:/);
});
