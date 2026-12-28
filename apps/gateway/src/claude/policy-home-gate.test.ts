// The agent home through both executor gates (s-feat-1, r-home-1): the real pi extension under Bun
// and under Node (the runtime pi runs it in), and the Claude backend's canUseTool, on a real tree
// whose links make the lexical path and the opened path differ. Caller: `bun test`.

import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Options, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import piApprovalExtension from "../executor/pi-approval-ext";
import { startTask, type QueryFn } from "./executor";

type Outcome = "allow" | "ask" | "deny";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/**
 * The agent home is base/home and the task runs in home/task. features/jump -> ../../outside/deep,
 * features/hop -> jump/../directory, features/dangling -> hop/new-file, with a decoy features/directory:
 * a write to features/dangling lands in outside/directory/new-file. features/inner -> directory stays
 * inside the home; home/up -> ../outside leaves it. keep/.ENV and keep/X.PEM exist.
 */
function layout() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "ha-homegate-")));
  dirs.push(base);
  const root = join(base, "home");
  const features = join(root, "features");
  const cwd = join(root, "task");
  const home = join(base, "owner");
  for (const dir of [join(features, "directory"), join(features, "keep"), join(base, "outside", "deep"), join(base, "outside", "directory"), cwd, home]) {
    mkdirSync(dir, { recursive: true });
  }
  symlinkSync("../../outside/deep", join(features, "jump"));
  symlinkSync("jump/../directory", join(features, "hop"));
  symlinkSync("hop/new-file", join(features, "dangling"));
  symlinkSync("directory", join(features, "inner"));
  symlinkSync("../outside", join(root, "up"));
  writeFileSync(join(features, "keep", ".ENV"), "KEY=1");
  writeFileSync(join(features, "keep", "X.PEM"), "key");
  const cases: Array<{ name: string; tool: "Read" | "Write" | "Edit"; path: string; expected: Outcome }> = [
    { name: "a dangling link through link then ..", tool: "Write", path: join(features, "dangling"), expected: "ask" },
    { name: "a new feature program", tool: "Write", path: join(features, "new", "run"), expected: "allow" },
    { name: "a write in the home outside the task's directory", tool: "Write", path: join(root, "notes", "today.md"), expected: "allow" },
    { name: "a link that stays inside the home", tool: "Write", path: join(features, "inner", "x"), expected: "allow" },
    { name: "a path with .. that stays inside the home", tool: "Write", path: `${features}/new/../other`, expected: "allow" },
    { name: "a write outside the home", tool: "Write", path: join(base, "outside", "x.txt"), expected: "ask" },
    { name: "a relative path through a link that leaves the home", tool: "Write", path: "../up/x.txt", expected: "ask" },
    { name: "an upper-case env file, written", tool: "Write", path: join(features, "new", ".ENV"), expected: "deny" },
    { name: "a mixed-case env file, edited", tool: "Edit", path: join(features, "new", ".Env"), expected: "deny" },
    { name: "an upper-case key file, written", tool: "Write", path: join(features, "new", "x.PEM"), expected: "deny" },
    { name: "an existing upper-case env file, read", tool: "Read", path: join(features, "keep", ".ENV"), expected: "deny" },
    { name: "an existing upper-case key file, read", tool: "Read", path: join(features, "keep", "X.PEM"), expected: "deny" },
  ];
  const env = {
    HOMEAGENT_HOME: home, HOMEAGENT_OPEN: "1",
    HOMEAGENT_SCOPE_ROOT: root, HOMEAGENT_SKILL_ROOT: join(root, "skill-lib"),
  };
  return { base, root, features, cwd, home, cases, env };
}

test("the pi gate under Node: no allow through a link that leaves the home, and the allowed write lands where it was checked", () => {
  const world = layout();
  const calls = [
    ...world.cases.map((sample) => ({ toolName: sample.tool.toLowerCase(), path: sample.path })),
    // Proof that the layout is a real escape: written anyway, through Node's fs, it lands outside.
    { toolName: "write", path: join(world.features, "dangling"), force: true },
  ];
  const run = spawnSync("node", [join(import.meta.dir, "home-gate.node.mjs"), JSON.stringify({ cwd: world.cwd, env: world.env, calls })], { encoding: "utf8" });
  expect(run.stderr).toBe("");
  const outcomes = JSON.parse(run.stdout) as Array<{ outcome: Outcome; refused: boolean }>;
  expect(outcomes.map((entry) => entry.outcome)).toEqual([...world.cases.map((sample) => sample.expected), "ask"]);
  expect(outcomes[7]?.refused).toBe(true);
  expect(existsSync(join(world.features, "new", "run"))).toBe(true);
  expect(existsSync(join(world.root, "notes", "today.md"))).toBe(true);
  expect(existsSync(join(world.base, "outside", "directory", "new-file"))).toBe(true);
  expect(existsSync(join(world.features, "directory", "new-file"))).toBe(false);
  expect(existsSync(join(world.base, "outside", "x.txt"))).toBe(false);
});

test("the pi gate under Bun gives the same outcomes", async () => {
  const world = layout();
  type Handler = (event: { toolName: string; input: Record<string, unknown> }, ctx: unknown) => Promise<{ block: true } | undefined>;
  let handler: Handler | undefined;
  piApprovalExtension({ on: (_event: string, registered: unknown) => { handler = registered as Handler; } } as never);
  const before = { cwd: process.cwd(), env: Object.fromEntries(Object.keys(world.env).map((key) => [key, process.env[key]])) };
  try {
    process.chdir(world.cwd);
    Object.assign(process.env, world.env);
    for (const sample of world.cases) {
      let asked = false;
      const blocked = await handler!({ toolName: sample.tool.toLowerCase(), input: { path: sample.path } }, {
        ui: { confirm: async () => { asked = true; return false; }, notify: () => {} },
      });
      expect([sample.name, asked ? "ask" : blocked === undefined ? "allow" : "deny"]).toEqual([sample.name, sample.expected]);
    }
  } finally {
    process.chdir(before.cwd);
    for (const [key, value] of Object.entries(before.env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("the Claude gate gives the same outcomes", async () => {
  const world = layout();
  let options: Options = {};
  const query = ((params: { prompt: AsyncIterable<SDKUserMessage>; options?: Options }) => {
    options = params.options ?? {};
    void (async () => { for await (const _ of params.prompt) { /* drained */ } })();
    return { async *[Symbol.asyncIterator]() { await new Promise<void>(() => {}); } };
  }) as unknown as QueryFn;
  const handle = startTask({
    cwd: world.cwd, root: world.root, objective: "x", constraints: [], acceptance: [], home: world.home, skillRoot: join(world.root, "skill-lib"),
    env: { PATH: "/usr/bin", HOME: world.home }, sandbox: "off", query,
  });
  const asked: string[] = [];
  void (async () => {
    for await (const event of handle.events) if (event.type === "approval_request") asked.push(event.requestId);
  })();
  for (const sample of world.cases) {
    const result = options.canUseTool!(sample.tool, { file_path: sample.path }, { signal: new AbortController().signal, toolUseID: "t", requestId: "r" });
    const first = await Promise.race([result, Bun.sleep(50).then(() => "waiting" as const)]);
    let outcome: Outcome = "ask";
    if (first === "waiting") {
      handle.answer(asked.at(-1)!, "deny");
      await result;
    } else {
      outcome = first!.behavior;
    }
    expect([sample.name, outcome]).toEqual([sample.name, sample.expected]);
  }
});
