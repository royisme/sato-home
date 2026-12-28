// The Claude backend's gate against pi's (s-sbx-6, F5): the same samples go through canUseTool of
// claude/executor.ts and through the real pi extension, with the sandbox on and off, and both must
// ask, refuse or allow alike. Also the SDK `sandbox` option the Claude backend passes. Caller: `bun test`.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Options, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { config } from "../config";
import { noteList } from "../agent/tool-notes";
import piApprovalExtension from "../executor/pi-approval-ext";
import type { TaskEvent } from "../executor/types";
import { startTask, type QueryFn } from "./executor";

type Outcome = "allow" | "ask" | "deny";
type Sample = { name: string; claude: [string, Record<string, string>]; pi: [string, Record<string, string>] };

const world = { home: "", worktree: "", elsewhere: "" };
// The pi gate reads its scope from the process, so the test sets these and puts them back.
const ENV = ["HOMEAGENT_HOME", "HOMEAGENT_SANDBOXED", "HOMEAGENT_OPEN", "HOMEAGENT_SKILL_ROOT"] as const;
const before = { cwd: process.cwd(), env: Object.fromEntries(ENV.map((name) => [name, process.env[name]])) };

beforeAll(() => {
  const dir = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  world.home = dir("claude-parity-home-");
  world.worktree = dir("claude-parity-wt-");
  world.elsewhere = dir("claude-parity-else-");
  mkdirSync(join(world.home, ".ssh"));
  writeFileSync(join(world.home, ".ssh/id_rsa"), "key");
  writeFileSync(join(world.worktree, ".env"), "KEY=1");
  writeFileSync(join(world.elsewhere, "x.txt"), "x");
});

afterAll(() => {
  process.chdir(before.cwd);
  for (const name of ENV) {
    if (before.env[name] === undefined) delete process.env[name];
    else process.env[name] = before.env[name];
  }
  for (const dir of Object.values(world)) rmSync(dir, { recursive: true, force: true });
});

/** Only the options matter: the session never yields and is never closed. */
const captureOptions = () => {
  let options: Options = {};
  const query = ((params: { prompt: AsyncIterable<SDKUserMessage>; options?: Options }) => {
    options = params.options ?? {};
    void (async () => { for await (const _ of params.prompt) { /* drained */ } })();
    return { async *[Symbol.asyncIterator]() { await new Promise<void>(() => {}); } };
  }) as unknown as QueryFn;
  return { query, options: () => options };
};

/** The Claude gate: one tool call, and whether it was allowed, refused or parked for the owner. */
const claudeGate = (sandbox: "srt" | "off") => {
  const fake = captureOptions();
  const handle = startTask({
    cwd: world.worktree, root: world.worktree, objective: "x", constraints: [], acceptance: [], home: world.home,
    env: { PATH: "/usr/bin", HOME: world.home }, sandbox, query: fake.query,
  });
  const asked: string[] = [];
  void (async () => {
    for await (const event of handle.events) if (event.type === "approval_request") asked.push(event.requestId);
  })();
  return async (tool: string, input: Record<string, string>): Promise<Outcome> => {
    const result = fake.options().canUseTool!(tool, input, { signal: new AbortController().signal, toolUseID: "t", requestId: "r" });
    const first = await Promise.race([result, Bun.sleep(50).then(() => "waiting" as const)]);
    if (first !== "waiting") return first!.behavior;
    handle.answer(asked.at(-1)!, "deny");
    await result;
    return "ask";
  };
};

/** The pi gate: the real extension, scoped by the env and the working directory as pi-session.ts sets them. */
const piGate = (sandbox: "srt" | "off") => {
  type Handler = (event: { toolName: string; input: Record<string, unknown> }, ctx: unknown) => Promise<{ block: true } | undefined>;
  let handler: Handler | undefined;
  piApprovalExtension({ on: (_event: string, registered: unknown) => { handler = registered as Handler; } } as never);
  return async (tool: string, input: Record<string, string>): Promise<Outcome> => {
    process.chdir(world.worktree);
    process.env.HOMEAGENT_HOME = world.home;
    // pi-session.ts sets one of the two: srt holds the commands, or the hard stops alone do (s-open-1).
    delete process.env.HOMEAGENT_SANDBOXED;
    delete process.env.HOMEAGENT_OPEN;
    process.env[sandbox === "srt" ? "HOMEAGENT_SANDBOXED" : "HOMEAGENT_OPEN"] = "1";
    let asked = false;
    const blocked = await handler!({ toolName: tool, input }, {
      ui: { confirm: async () => { asked = true; return false; } },
    });
    return asked ? "ask" : blocked === undefined ? "allow" : "deny";
  };
};

const samples = (): Array<Sample & { off: Outcome; srt: Outcome }> => [
  { name: "write inside the worktree", claude: ["Write", { file_path: join(world.worktree, "new.txt") }], pi: ["write", { path: join(world.worktree, "new.txt") }], off: "allow", srt: "allow" },
  { name: "write outside the worktree", claude: ["Write", { file_path: join(world.elsewhere, "x.txt") }], pi: ["write", { path: join(world.elsewhere, "x.txt") }], off: "ask", srt: "ask" },
  { name: "write to a login file", claude: ["Write", { file_path: join(world.home, ".zshrc") }], pi: ["write", { path: join(world.home, ".zshrc") }], off: "deny", srt: "deny" },
  { name: "read of an env file", claude: ["Read", { file_path: join(world.worktree, ".env") }], pi: ["read", { path: join(world.worktree, ".env") }], off: "deny", srt: "deny" },
  { name: "read of a key", claude: ["Read", { file_path: join(world.home, ".ssh/id_rsa") }], pi: ["read", { path: join(world.home, ".ssh/id_rsa") }], off: "deny", srt: "deny" },
  { name: "read outside the worktree", claude: ["Read", { file_path: join(world.elsewhere, "x.txt") }], pi: ["read", { path: join(world.elsewhere, "x.txt") }], off: "allow", srt: "allow" },
  { name: "ls", claude: ["Bash", { command: "ls" }], pi: ["bash", { command: "ls" }], off: "allow", srt: "allow" },
  { name: "bun test", claude: ["Bash", { command: "bun test" }], pi: ["bash", { command: "bun test" }], off: "allow", srt: "allow" },
  { name: "bun run x", claude: ["Bash", { command: "bun run x" }], pi: ["bash", { command: "bun run x" }], off: "allow", srt: "allow" },
  { name: "git push", claude: ["Bash", { command: "git push" }], pi: ["bash", { command: "git push" }], off: "ask", srt: "ask" },
];

for (const sandbox of ["off", "srt"] as const) {
  test(`the Claude gate and pi's ask for the same classes (sandbox ${sandbox})`, async () => {
    const claude = claudeGate(sandbox);
    const pi = piGate(sandbox);
    const seen: Record<string, [Outcome, Outcome]> = {};
    for (const sample of samples()) seen[sample.name] = [await claude(...sample.claude), await pi(...sample.pi)];
    expect(seen).toEqual(Object.fromEntries(samples().map((sample) => [sample.name, [sample[sandbox], sample[sandbox]]])));
  });
}

test("a path that can never be granted is refused with no card, and the model is told the host refused it", async () => {
  const fake = captureOptions();
  const handle = startTask({
    cwd: world.worktree, root: world.worktree, objective: "x", constraints: [], acceptance: [], home: world.home,
    env: { PATH: "/usr/bin" }, sandbox: "off", query: fake.query,
  });
  const cards: string[] = [];
  void (async () => {
    for await (const event of handle.events) if (event.type === "approval_request") cards.push(event.requestId);
  })();
  const result = await fake.options().canUseTool!(
    "Write", { file_path: join(world.home, ".zshrc") },
    { signal: new AbortController().signal, toolUseID: "t", requestId: "r" },
  );
  expect(result).toMatchObject({ behavior: "deny", message: expect.stringContaining("it can never be granted") });
  expect(cards).toEqual([]);
});

// s-sbx-7: every canUseTool decision becomes the same `verdict` event a pi task's gate reports
// (s-aud-1's shape, as agent/task-round.test.ts asserts it), pushed into the executor's own queue.
/** One Claude task whose gate's verdict events and cards are collected while the test drives it. */
const verdictsTask = (params: Partial<Parameters<typeof startTask>[0]> = {}) => {
  const fake = captureOptions();
  const handle = startTask({
    cwd: world.worktree, root: world.worktree, objective: "x", constraints: [], acceptance: [], home: world.home,
    env: { PATH: "/usr/bin", HOME: world.home }, sandbox: "off" as const,
    ...params, query: fake.query,
  });
  const verdicts: TaskEvent[] = [];
  const cards: string[] = [];
  void (async () => {
    for await (const event of handle.events) {
      if (event.type === "verdict") verdicts.push(event);
      if (event.type === "approval_request") cards.push(event.requestId);
    }
  })();
  const call = (tool: string, input: Record<string, string>) =>
    fake.options().canUseTool!(tool, input, { signal: new AbortController().signal, toolUseID: "t", requestId: "r" });
  return {
    verdicts, cards, call,
    answer: (decision: "allow" | "deny") => handle.answer(cards.at(-1)!, decision),
    drain: async () => await Bun.sleep(10),
  };
};

test("an allow decision reports the same verdict event as pi's gate, the Skill and library allows too (s-sbx-7)", async () => {
  const lib = join(world.worktree, "skill-lib");
  mkdirSync(join(lib, "skills/canary"), { recursive: true });
  const task = verdictsTask({ skillRoot: lib });
  expect((await task.call("Write", { file_path: join(world.worktree, "new.txt") }))!.behavior).toBe("allow");
  expect((await task.call("Skill", { skill: "homeagent:canary" }))!.behavior).toBe("allow");
  expect((await task.call("Read", { file_path: join(lib, "skills/canary/SKILL.md") }))!.behavior).toBe("allow");
  await task.drain();
  expect(task.verdicts).toEqual([
    { type: "verdict", layer: "rule", tool: "Write", input: { file_path: join(world.worktree, "new.txt") }, verdict: "allow", reason: "Write: inside the agent home" },
    { type: "verdict", layer: "rule", tool: "Skill", input: { skill: "homeagent:canary" }, verdict: "allow", reason: "Skill: the shared library" },
    { type: "verdict", layer: "rule", tool: "Read", input: { file_path: join(lib, "skills/canary/SKILL.md") }, verdict: "allow", reason: "Read: inside the agent home" },
  ]);
  rmSync(lib, { recursive: true, force: true });
});

test("an ask decision reports the same verdict event as pi's gate when the card parks (s-sbx-7)", async () => {
  const task = verdictsTask();
  const pending = task.call("Write", { file_path: join(world.elsewhere, "x.txt") });
  expect(await Promise.race([pending, Bun.sleep(50).then(() => "parked" as const)])).toBe("parked");
  expect(task.cards).toHaveLength(1);
  task.answer("deny");
  expect((await pending)!.behavior).toBe("deny");
  await task.drain();
  expect(task.verdicts).toEqual([
    { type: "verdict", layer: "rule", tool: "Write", input: { file_path: join(world.elsewhere, "x.txt") }, verdict: "ask", reason: `Write: ${join(world.elsewhere, "x.txt")} is outside the agent home` },
  ]);
});

test("a deny decision reports the same verdict event as pi's gate (s-sbx-7)", async () => {
  const task = verdictsTask();
  expect(await task.call("Read", { file_path: join(world.worktree, ".env") })).toMatchObject({ behavior: "deny" });
  expect(task.cards).toEqual([]);
  await task.drain();
  expect(task.verdicts).toEqual([
    { type: "verdict", layer: "rule", tool: "Read", input: { file_path: join(world.worktree, ".env") }, verdict: "deny", reason: `Read: ${join(world.worktree, ".env")} is a key or env file` },
  ]);
});

test("a no-card refusal still reports the decide() verdict pi's gate reports, with no card (s-sbx-7)", async () => {
  const task = verdictsTask();
  expect(await task.call("Write", { file_path: join(world.home, ".zshrc") }))
    .toMatchObject({ behavior: "deny", message: expect.stringContaining("it can never be granted") });
  expect(task.cards).toEqual([]);
  await task.drain();
  expect(task.verdicts).toEqual([
    { type: "verdict", layer: "rule", tool: "Write", input: { file_path: join(world.home, ".zshrc") }, verdict: "ask", reason: `Write: ${join(world.home, ".zshrc")} is outside the agent home` },
  ]);
});

// Purpose: the real Claude and pi gates refuse the same over-cap notes write with the same private message.
test("tool-note list growth is denied identically by both backend gates", async () => {
  const library = join(world.worktree, "skill-lib");
  const dir = join(library, "tool-notes");
  mkdirSync(dir, { recursive: true });
  for (let i = 0; i < 26; i++) writeFileSync(join(dir, `n${i}.md`), `# ${"x".repeat(141)}`);
  const path = join(dir, "new.md");
  const task = verdictsTask({ skillRoot: library });
  const content = `# ${"y".repeat(150)}`;
  const after = noteList(dir, { name: "new.md", text: content }).join("\n").length;
  expect(noteList(dir).join("\n").length).toBeLessThanOrEqual(4000);
  expect(after).toBeGreaterThan(4000);
  const reason = `The tool-notes list in every task's brief would be ${after} characters; its cap is 4000. Nothing was written.`;
  expect(await task.call("Write", { file_path: path, content })).toEqual({ behavior: "deny", message: reason });
  process.chdir(world.worktree);
  process.env.HOMEAGENT_SKILL_ROOT = library;
  type Handler = (event: { toolName: string; input: Record<string, unknown> }, ctx: { ui: { confirm(): Promise<boolean> } }) => Promise<{ block: true; reason?: string } | undefined>;
  let handler: Handler | undefined;
  piApprovalExtension({ on: (_event, registered) => { handler = registered; } });
  try {
    expect(await handler!({ toolName: "write", input: { path, content } }, { ui: { confirm: async () => false } }))
      .toEqual({ block: true, reason });
    expect(task.cards).toEqual([]);
  } finally {
    delete process.env.HOMEAGENT_SKILL_ROOT;
    rmSync(library, { recursive: true, force: true });
  }
});

test("on srt the SDK gets the pi profile with Bash left to canUseTool; off, no sandbox option", () => {
  const on = captureOptions();
  startTask({
    cwd: world.worktree, root: world.worktree, objective: "x", constraints: [], acceptance: [], home: world.home,
    env: { PATH: "/usr/bin", HOME: world.home }, sandbox: "srt", query: on.query,
  });
  const sandbox = on.options().sandbox!;
  expect(sandbox).toMatchObject({
    enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: false, allowUnsandboxedCommands: false,
    network: { allowedDomains: config.executor.allowedDomains },
  });
  // Plain strings: the worktree is writable, the owner's keys are not readable.
  expect(sandbox.filesystem?.allowWrite).toContain(world.worktree);
  expect(sandbox.filesystem?.denyRead).toContain(join(world.home, ".ssh"));
  for (const list of [sandbox.filesystem?.allowWrite, sandbox.filesystem?.denyRead, sandbox.filesystem?.denyWrite])
    expect(list?.every((entry) => typeof entry === "string")).toBe(true);

  const off = captureOptions();
  startTask({
    cwd: world.worktree, root: world.worktree, objective: "x", constraints: [], acceptance: [], home: world.home,
    env: { PATH: "/usr/bin", HOME: world.home }, sandbox: "off", query: off.query,
  });
  expect(off.options().sandbox).toBeUndefined();
});
