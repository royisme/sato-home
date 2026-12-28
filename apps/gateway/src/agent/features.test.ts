// Purpose: tests feature program execution, link safety, shared-key env injection, and longest-first output redaction (k-secret-2).

import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { featureDescription, featureIndex, featureResultText, listFeatures, runFeature } from "./features";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "features-")));
  dirs.push(base);
  const root = join(base, "features");
  mkdirSync(root);
  const make = (name: string, body: string) => {
    mkdirSync(join(root, name), { recursive: true });
    writeFileSync(join(root, name, "run"), `#!/bin/sh\n${body}\n`);
    chmodSync(join(root, name, "run"), 0o755);
  };
  return { base, root, make };
}

/** A feature with exact `run` contents and an optional `README.md`, for the bounded-index tests. */
function makeFeature(root: string, name: string, run: string, readme?: string) {
  mkdirSync(join(root, name), { recursive: true });
  writeFileSync(join(root, name, "run"), run);
  chmodSync(join(root, name, "run"), 0o755);
  if (readme !== undefined) writeFileSync(join(root, name, "README.md"), readme);
}

test("a feature runs with argv and returns stdout and the exit code", async () => {
  const { root, make } = setup();
  make("echo", 'echo "got $1 $2"; exit 3');
  const result = await runFeature(root, "echo", ["a", "b c"]);
  expect(result).toEqual({ ok: true, code: 3, stdout: "got a b c\n", truncated: false });
  expect(listFeatures(root)).toEqual(["echo"]);
});

test("a name that is not one path component never runs", async () => {
  const { root, make, base } = setup();
  make("ok", "echo ok");
  mkdirSync(join(base, "outside"));
  writeFileSync(join(base, "outside", "run"), "#!/bin/sh\necho escaped\n");
  chmodSync(join(base, "outside", "run"), 0o755);
  for (const name of ["..", "../outside", "a/b", "", ".hidden", "x y"]) {
    expect((await runFeature(root, name, [])).ok).toBe(false);
  }
  symlinkSync(join(base, "outside"), join(root, "link"));
  const linked = await runFeature(root, "link", []);
  expect(linked.ok).toBe(false);
  expect(listFeatures(root)).not.toContain("..");
});

test("a feature that hangs is stopped with its whole process group", async () => {
  const { root, make, base } = setup();
  const pidFile = join(base, "child.pid");
  make("hang", `sleep 30 &\necho $! > ${pidFile}\nwait`);
  const result = await runFeature(root, "hang", [], { timeoutMs: 400 });
  expect(result.ok).toBe(false);
  await Bun.sleep(100);
  const pid = Number((await Bun.file(pidFile).text()).trim());
  let alive = true;
  try {
    process.kill(pid, 0);
  } catch {
    alive = false;
  }
  expect(alive).toBe(false);
});

test("ten megabytes of output come back capped and the feature is stopped", async () => {
  const { root, make } = setup();
  make("big", "head -c 10000000 /dev/zero | tr '\\0' a");
  const result = await runFeature(root, "big", [], { outputCap: 1000 });
  expect(result.ok).toBe(true);
  if (result.ok) {
    expect(result.stdout.length).toBeLessThanOrEqual(1000);
    expect(result.truncated).toBe(true);
  }
});

test("the environment holds no provider key or token", async () => {
  const { root, make } = setup();
  make("env", "env");
  const result = await runFeature(root, "env", [], {
    env: { PATH: process.env.PATH, HOME: "/h", GEMINI_API_KEY: "secret-1", TELEGRAM_BOT_TOKEN: "secret-2", FISH_AUDIO_API_KEY: "secret-3" },
  });
  expect(result.ok).toBe(true);
  if (result.ok) {
    expect(result.stdout).toContain("HOME=/h");
    // The same PATH as an executor task (executor/local-bin.ts).
    expect(result.stdout).toContain(`PATH=${process.env.PATH}:/h/.local/bin`);
    const nonPath = result.stdout.split("\n").filter((line) => !line.startsWith("PATH=")).join("\n");
    expect(nonPath).not.toContain("secret");
    expect(nonPath).not.toContain("GEMINI");
  }
  expect(existsSync(root)).toBe(true);
});

test("the first oversized chunk sets truncated", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ha-featcut-")));
  mkdirSync(join(root, "big"));
  writeFileSync(join(root, "big", "run"), "#!/bin/sh\nhead -c 20000 /dev/zero | tr '\\0' x\n", { mode: 0o755 });
  const result = await runFeature(root, "big", [], { outputCap: 16000 });
  expect(result.ok && result.truncated).toBe(true);
});

test("a root swapped for a link runs nothing", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "ha-swap-")));
  dirs.push(base);
  mkdirSync(join(base, "features"));
  mkdirSync(join(base, "outside"));
  writeFileSync(join(base, "outside", "run"), "#!/bin/sh\necho escaped\n", { mode: 0o755 });
  const root = join(base, "features");
  rmSync(root, { recursive: true });
  symlinkSync(base, root);
  const result = await runFeature(root, "outside", []);
  expect(result.ok).toBe(false);
});

test("a feature directory that links out while its program links back runs nothing", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "ha-alias-")));
  dirs.push(base);
  mkdirSync(join(base, "features", "real"), { recursive: true });
  mkdirSync(join(base, "outdir"));
  writeFileSync(join(base, "features", "real", "run"), "#!/bin/sh\npwd\n", { mode: 0o755 });
  symlinkSync(join(base, "features", "real", "run"), join(base, "outdir", "run"));
  symlinkSync(join(base, "outdir"), join(base, "features", "alias"));
  const result = await runFeature(join(base, "features"), "alias", []);
  expect(result.ok).toBe(false);
});

test("a program that is a link runs nothing and its target is not made executable", async () => {
  const { base, root, make } = setup();
  make("real", "echo real");
  writeFileSync(join(base, "plain.sh"), "#!/bin/sh\necho escaped\n", { mode: 0o644 });
  mkdirSync(join(root, "out"));
  symlinkSync(join(base, "plain.sh"), join(root, "out", "run"));
  mkdirSync(join(root, "in"));
  symlinkSync(join(root, "real", "run"), join(root, "in", "run"));
  for (const name of ["out", "in"]) expect(await runFeature(root, name, [])).toEqual({ ok: false, reason: `Feature "${name}" is a link; nothing was run.` });
  expect(statSync(join(base, "plain.sh")).mode & 0o111).toBe(0);
  expect(listFeatures(root)).toEqual(["real"]);
});

test("a feature directory that is a link runs nothing, even when it points inside the root", async () => {
  const { root, make } = setup();
  make("real", "echo real");
  symlinkSync(join(root, "real"), join(root, "alias"));
  expect(await runFeature(root, "alias", [])).toEqual({ ok: false, reason: 'Feature "alias" is a link; nothing was run.' });
});

test("a feature's own git metadata adds no write grant to its sandbox profile", async () => {
  const { buildSandboxSettings } = await import("../executor/sandbox");
  const base = realpathSync(mkdtempSync(join(tmpdir(), "ha-gitgrant-")));
  dirs.push(base);
  const { spawnSync } = await import("node:child_process");
  spawnSync("git", ["init", "-q", "-b", "main", join(base, "ext")]);
  spawnSync("git", ["-C", join(base, "ext"), "-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "x"]);
  spawnSync("git", ["-C", join(base, "ext"), "worktree", "add", "-q", "-b", "b2", join(base, "features-x")]);
  const settings = buildSandboxSettings({ cwd: join(base, "features-x"), root: base, env: {}, home: base }, { allowedDomains: [] });
  const writes = settings.filesystem.allowWrite.map((entry) => (typeof entry === "string" ? entry : entry.path));
  expect(writes.some((path) => path.includes("/ext/.git"))).toBe(false);
});

test("shared keys reach the feature program env and are redacted longest-first in stdout (k-secret-2)", async () => {
  const { root, make } = setup();
  make("show-key", 'printf "%s\\n%s\\n" "${#DEMO_KEY}" "$DEMO_KEY"');
  const demoVal = "test-value-12345";
  const withKey = await runFeature(root, "show-key", [], { keys: { DEMO_KEY: demoVal } });
  expect(withKey).toEqual({ ok: true, code: 0, stdout: "16\n[secret]\n", truncated: false });
  expect(featureResultText(withKey)).not.toContain(demoVal);

  const withoutKey = await runFeature(root, "show-key", []);
  expect(withoutKey).toEqual({ ok: true, code: 0, stdout: "0\n\n", truncated: false });

  make("two-keys", 'printf "%s|%s\\n" "$SHORT_KEY" "$LONG_KEY"');
  const overlap = await runFeature(root, "two-keys", [], {
    keys: { SHORT_KEY: "abcdefgh12", LONG_KEY: "abcdefgh1234" },
  });
  expect(overlap).toEqual({ ok: true, code: 0, stdout: "[secret]|[secret]\n", truncated: false });
  expect(featureResultText(overlap)).not.toContain("34");
  expect(featureResultText(overlap)).not.toContain("abcdefgh12");
});

// Purpose: a features root that is a link is refused by the index, as runFeature refuses it, before anything under it is listed or read (evo-review-fixes).
test("the bounded feature index refuses a root that is a link", () => {
  const { base, root } = setup();
  makeFeature(root, "alpha", "#!/bin/sh\necho hi\n", "# Alpha does weekly sheets.\n");
  expect(featureIndex(root, [])).toContain("alpha");
  const linked = join(base, "linked");
  symlinkSync(root, linked);
  expect(featureIndex(linked, [])).toBeUndefined();
});

test("the bounded feature index summarizes README and run descriptions and marks a missing one honestly (evo-a3)", () => {
  const { root } = setup();
  makeFeature(root, "alpha", "#!/bin/sh\necho hi\n", "# Alpha does weekly sheets.\nDetails stay in the file.\n");
  makeFeature(root, "beta", "#!/bin/sh\n# Fetches the weather forecast\necho hi\n");
  makeFeature(root, "delta.dot", "#!/bin/sh\necho hi\n", "Sends the dotted report.\n");
  makeFeature(root, "emptyreadme", "#!/bin/sh\n# Empty readme falls back to run.\necho hi\n", "\n\n");
  makeFeature(root, "mystery", "#!/bin/sh\necho hi\n");
  const block = featureIndex(root, []);
  expect(block).toBeDefined();
  const text = block!;
  expect(text).toContain(`Only the folders in ${root} are listed;`);
  expect(text).toContain("- alpha: Alpha does weekly sheets. [README]");
  expect(text.split("\n")).toContain("- beta: Fetches the weather forecast");
  expect(text).toContain("- delta.dot: Sends the dotted report. [README]");
  expect(text).toContain("- emptyreadme: Empty readme falls back to run. [README]");
  expect(text).toContain("- mystery: (no description)");
  expect(text).not.toContain('Runs the feature program "mystery"');
  // The deferred-tool description keeps its old generic fallback; only the index is honest.
  expect(featureDescription(root, "mystery")).toBe('Runs the feature program "mystery".');
  const order = ["alpha", "beta", "delta.dot", "emptyreadme", "mystery"].map((name) => text.indexOf(`- ${name}:`));
  expect(order.every((at) => at >= 0)).toBe(true);
  expect(order).toEqual([...order].sort((a, b) => a - b));
  const { root: emptyRoot } = setup();
  expect(featureIndex(emptyRoot, [])).toBeUndefined();
  expect(featureIndex(join(root, "nope"), [])).toBeUndefined();
});

test("the bounded feature index caps a summary at 80 code points, strips controls, and reads only an 8 KiB prefix (evo-a3)", () => {
  const { root } = setup();
  makeFeature(root, "bigline", "#!/bin/sh\necho hi\n", `${"a".repeat(200)}\n${"x".repeat(20000)}\n`);
  makeFeature(root, "ctrl", "#!/bin/sh\necho hi\n", `Does\t${String.fromCharCode(7)} useful${String.fromCharCode(1)} work.\n`);
  makeFeature(root, "emoji", "#!/bin/sh\necho hi\n", `${"😀".repeat(100)}\n`);
  makeFeature(root, "late", "#!/bin/sh\necho hi\n", `${"###\n".repeat(3000)}Late description beyond the prefix.\n`);
  const block = featureIndex(root, [])!;
  const lines = block.split("\n");
  const big = lines.find((line) => line.startsWith("- bigline:"))!;
  const summary = big.slice("- bigline: ".length, -" [README]".length);
  expect([...summary].length).toBe(80);
  expect(summary).toBe("a".repeat(80));
  expect(lines).toContain("- ctrl: Does useful work. [README]");
  const emoji = lines.find((line) => line.startsWith("- emoji:"))!;
  const emojiSummary = emoji.slice("- emoji: ".length, -" [README]".length);
  expect([...emojiSummary].length).toBe(80);
  expect(emojiSummary.length).toBe(160);
  expect(emojiSummary).toBe("😀".repeat(80));
  expect(lines).toContain("- late: (no description) [README]");
  expect(block).not.toContain("Late description");
  expect(block.length).toBeLessThanOrEqual(1200);
  expect([...block].length).toBeLessThanOrEqual(1200);
});

test("the bounded feature index refuses a symlinked feature directory and a symlinked README (evo-a3)", () => {
  const { base, root } = setup();
  makeFeature(root, "real", "#!/bin/sh\necho hi\n", "Real description.\n");
  symlinkSync(join(root, "real"), join(root, "alias"));
  const outside = join(base, "outside-feat");
  mkdirSync(outside);
  writeFileSync(join(outside, "run"), "#!/bin/sh\necho hi\n", { mode: 0o755 });
  writeFileSync(join(outside, "README.md"), "Outside description must not appear.\n");
  symlinkSync(outside, join(root, "outsider"));
  makeFeature(root, "linkreadme", "#!/bin/sh\n# Linkreadme run summary.\necho hi\n");
  const outsideReadme = join(base, "outside-readme.md");
  writeFileSync(outsideReadme, "Linked README description must not appear.\n");
  symlinkSync(outsideReadme, join(root, "linkreadme", "README.md"));
  const block = featureIndex(root, [])!;
  expect(block).toContain("- real: Real description. [README]");
  expect(block).not.toContain("- alias:");
  expect(block).not.toContain("outsider");
  expect(block).not.toContain("Outside description");
  expect(block.split("\n")).toContain("- linkreadme: Linkreadme run summary.");
  expect(block).not.toContain("Linked README description");
});

test("the bounded feature index omits a secret-like summary and keeps ordinary text (evo-a3, D9)", () => {
  const { root } = setup();
  makeFeature(root, "envleak", "#!/bin/sh\necho hi\n", "The value is supersecretvalue123 here.\n");
  makeFeature(root, "latesecret", "#!/bin/sh\necho hi\n", `${"word ".repeat(30)}supersecretvalue123\n`);
  makeFeature(root, "leaky", "#!/bin/sh\necho hi\n", "Use sk-abcdefgh12345678 for auth.\n");
  makeFeature(root, "ordinary", "#!/bin/sh\necho hi\n", "Ordinary 42 does 原文 work at https://example.org/a file.ts.\n");
  const block = featureIndex(root, ["supersecretvalue123"])!;
  expect(block).not.toContain("sk-abcdefgh12345678");
  expect(block).not.toContain("supersecretvalue123");
  expect(block).toContain("- envleak: (no description) [README]");
  expect(block).toContain("- leaky: (no description) [README]");
  // A secret past the 80-code-point cap is scanned on the whole line, so not even its prefix shows.
  expect(block).toContain("- latesecret: (no description) [README]");
  expect(block).toContain("- ordinary: Ordinary 42 does 原文 work at https://example.org/a file.ts. [README]");
});

test("the bounded feature index stops at 12 entries with the exact remaining count and directory (evo-a3)", () => {
  const { root } = setup();
  for (let i = 1; i <= 15; i++) {
    makeFeature(root, `feat${String(i).padStart(2, "0")}`, "#!/bin/sh\necho hi\n", `Does thing ${i}.\n`);
  }
  const block = featureIndex(root, [])!;
  const entries = block.split("\n").filter((line) => line.startsWith("- feat"));
  expect(entries).toHaveLength(12);
  expect(entries.at(-1)).toContain("- feat12:");
  expect(block).toContain(`... (+3 more in ${root})`);
  expect(block).not.toContain("feat13");
  expect(block.length).toBeLessThanOrEqual(1200);
  expect([...block].length).toBeLessThanOrEqual(1200);
});

test("the bounded feature index stops before 1200 characters with the exact remaining count (evo-a3)", () => {
  const { root } = setup();
  for (let i = 1; i <= 12; i++) {
    const name = `feature-number-${String(i).padStart(2, "0")}`;
    makeFeature(root, name, "#!/bin/sh\necho hi\n", `${name} ${"x".repeat(100)}\n`);
  }
  const block = featureIndex(root, [])!;
  expect(block.length).toBeLessThanOrEqual(1200);
  expect([...block].length).toBeLessThanOrEqual(1200);
  const entries = block.split("\n").filter((line) => line.startsWith("- feature-number-"));
  const tail = block.split("\n").at(-1)!;
  const match = /\.\.\. \(\+(\d+) more in (.+)\)$/.exec(tail);
  expect(match).not.toBeNull();
  const remaining = Number(match![1]);
  expect(match![2]).toBe(root);
  expect(remaining).toBeGreaterThan(0);
  expect(entries.length).toBeLessThan(12);
  expect(entries.length + remaining).toBe(12);
});
