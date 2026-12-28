// Purpose: proves `homeagent config` manages env.json keys through `runCli` with fake terminal io, keeps secrets out of stdout/stderr/argv, and confirms overwrites or required removals without `(y/N)` (r-hacli-1).
import { beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SECRET_KEYS } from "../config/env-store";
import type { EnvIo } from "./env-cli";
import { runCli } from "./main";

const SECRET = "sk-fake-secret-123";
let home = "";
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "cli2-"));
});
const file = () => join(home, "env.json");
const run = (argv: string[], ioArg: EnvIo, env: Record<string, string | undefined> = { HOMEAGENT_HOME: home }) =>
  runCli(["config", ...argv], ioArg, { env, root: "." });

function io(over: Partial<EnvIo> = {}, answers: boolean[] = []) {
  const [out, err, questions] = [[] as string[], [] as string[], [] as string[]];
  let asked = 0;
  const fake: EnvIo = {
    out: (line) => void out.push(line),
    err: (line) => void err.push(line),
    confirm: async (question) => {
      questions.push(question);
      return answers[asked++] ?? false;
    },
    ...over,
  };
  return { io: fake, out, err, questions, all: () => [...out, ...err].join("\n") };
}

test("a secret typed at the prompt is saved mode 600 and never printed", async () => {
  let promptSeen = "";
  const t = io({
    readSecret: async (prompt) => {
      promptSeen = prompt;
      return SECRET;
    },
  });
  expect(await run(["set", "GEMINI_API_KEY"], t.io)).toBe(0);
  expect(promptSeen).toBe("GEMINI_API_KEY");
  expect(JSON.parse(readFileSync(file(), "utf8"))).toEqual({ GEMINI_API_KEY: SECRET });
  expect(statSync(file()).mode & 0o777).toBe(0o600);
  expect(t.all()).not.toContain(SECRET);
  expect(t.all()).toContain("next gateway start");
});

test("--stdin reads the secret from stdin, a secret in argv is refused and not saved", async () => {
  const refused = io();
  expect(await run(["set", "FISH_AUDIO_API_KEY", SECRET], refused.io)).toBe(1);
  expect(refused.all()).not.toContain(SECRET);
  expect(existsSync(file())).toBe(false);
  const piped = io({ readStdin: async () => `${SECRET}\n` });
  expect(await run(["set", "FISH_AUDIO_API_KEY", "--stdin"], piped.io)).toBe(0);
  expect(JSON.parse(readFileSync(file(), "utf8"))).toEqual({ FISH_AUDIO_API_KEY: SECRET });
  expect(piped.all()).not.toContain(SECRET);
});

test("list and get show only the state of a secret, a non-secret shows its value, a shell variable shadows", async () => {
  const set = io({ readStdin: async () => SECRET });
  await run(["set", "GEMINI_API_KEY", "--stdin"], set.io);
  await run(["set", "HOMEAGENT_WORKSPACE", "/tmp/ws"], set.io);
  const shadowed = io();
  await run(["list", "env"], shadowed.io, { HOMEAGENT_HOME: home, GEMINI_API_KEY: "from-shell-secret" });
  expect(shadowed.out[0]).toBe("env (env.json; a shell variable wins)");
  const line = (key: string) => shadowed.out.find((entry) => entry.startsWith(`  ${key} `))!;
  expect(line("GEMINI_API_KEY")).toMatch(/^ {2}GEMINI_API_KEY +shadowed \(the shell variable wins over env\.json\)$/);
  expect(line("HOMEAGENT_WORKSPACE")).toMatch(/^ {2}HOMEAGENT_WORKSPACE +\/tmp\/ws \(set \(file\)\)$/);
  expect(line("FISH_AUDIO_API_KEY")).toMatch(/^ {2}FISH_AUDIO_API_KEY +unset$/);
  // One value column for the whole block, and a secret never prints a value.
  expect(line("GEMINI_API_KEY").indexOf("shadowed")).toBe(line("HOMEAGENT_WORKSPACE").indexOf("/tmp/ws"));
  expect(line("GEMINI_API_KEY")).not.toContain("from-shell-secret");
  expect(shadowed.all()).not.toContain(SECRET);
  expect(shadowed.all()).not.toContain("from-shell-secret");
  const got = io();
  await run(["get", "GEMINI_API_KEY"], got.io);
  expect(got.out).toEqual(["set (file)"]);
});

test("replacing a saved secret asks confirm, n changes nothing, unset removes it", async () => {
  const first = io({ readStdin: async () => "old-secret" });
  await run(["set", "TELEGRAM_BOT_TOKEN", "--stdin"], first.io);
  const declined = io({ readStdin: async () => SECRET }, [false]);
  await run(["set", "TELEGRAM_BOT_TOKEN", "--stdin"], declined.io);
  expect(declined.questions).toEqual(["security risk — replace the saved TELEGRAM_BOT_TOKEN?"]);
  expect(declined.out).toContain("not changed");
  expect(JSON.parse(readFileSync(file(), "utf8")).TELEGRAM_BOT_TOKEN).toBe("old-secret");
  const unset = io();
  await run(["unset", "TELEGRAM_BOT_TOKEN"], unset.io);
  expect(JSON.parse(readFileSync(file(), "utf8"))).toEqual({});
});

test("no TTY and no --stdin fails with a hint", async () => {
  const t = io();
  expect(await run(["set", "GEMINI_API_KEY"], t.io)).toBe(1);
  expect(t.err.join("\n")).toContain("--stdin");
});

test("the secret keys are pinned: a new provider key must be added on purpose", () => {
  expect([...SECRET_KEYS].sort()).toEqual(
    [
      "BRAVE_API_KEY",
      "DISCORD_BOT_TOKEN",
      "ELEVENLABS_API_KEY",
      "EXA_API_KEY",
      "FISH_AUDIO_API_KEY",
      "GEMINI_API_KEY",
      "HOMEAGENT_RELAY_TOKEN",
      "HOMEAGENT_WEB_PASSWORD",
      "HOMEAGENT_WIFI_PASS",
      "LIVEKIT_API_KEY",
      "LIVEKIT_API_SECRET",
      "OMNIVOICE_API_KEY",
      "TAVILY_API_KEY",
      "TELEGRAM_BOT_TOKEN",
    ],
  );
});

test("unset of a required key asks confirm, n keeps it, --yes removes it", async () => {
  await run(["set", "GEMINI_API_KEY", "--stdin"], io({ readStdin: async () => SECRET }).io);
  const declined = io({}, [false]);
  await run(["unset", "GEMINI_API_KEY"], declined.io);
  expect(declined.questions).toEqual(["required key — remove GEMINI_API_KEY? The next gateway start will fail without it."]);
  expect(declined.out).toContain("not changed");
  expect(JSON.parse(readFileSync(file(), "utf8")).GEMINI_API_KEY).toBe(SECRET);
  await run(["unset", "GEMINI_API_KEY", "--yes"], io().io);
  expect(JSON.parse(readFileSync(file(), "utf8"))).toEqual({});
});
test("config set OMNIVOICE_URL refuses an address the gateway would refuse and leaves env.json alone (k-omnivoice-url-1)", async () => {
  for (const address of [
    "http://tts.example.test/v1/tts", "https://tts.example.test/v1/tts?key=1", "https://user:pw@example.com/v1/tts",
    "https://api.fish.audio/v1/tts", "https://tts.example.test/token/abc/tts",
  ]) {
    const t = io();
    expect(await run(["set", "OMNIVOICE_URL", address], t.io), address).toBe(1);
    expect(t.err.join("\n"), address).toContain("OMNIVOICE_URL must");
    expect(existsSync(file()), address).toBe(false);
  }
  for (const address of ["https://tts.example.test/v1/tts", "http://127.0.0.1:9000/speak"]) {
    const t = io();
    expect(await run(["set", "OMNIVOICE_URL", address], t.io), address).toBe(0);
    expect(JSON.parse(readFileSync(file(), "utf8")).OMNIVOICE_URL, address).toBe(address);
  }
});
