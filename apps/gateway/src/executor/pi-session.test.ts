// The pi session's launch arguments, first prompt, guarded MCP setup and shutdown with fake children.
// The "child" is usually `cat` writing its stdin to a file, so the test reads exactly what the host
// sent for a task, resume or skill review (s-loop-4). No pi or model runs.
// k-promptfail-2: a scripted child answers like an idle pi, and a cancel after a refused prompt
// resolves without waiting out `cancelWaitMs`.
// k-ext-1: the agent's MCP file adds the MCP extension, pi's codemode and tool search, their tools and
// the file's path only to a task with a kept server; every other start is today's.

import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startPiSession, type PiDeps, type PiStartParams } from "./pi-session";
import type { TaskHandle } from "./types";

const dirs: string[] = [];
const handles: TaskHandle[] = [];
afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.cancel();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const params = (extra: Partial<PiStartParams> = {}): PiStartParams => ({
  cwd: process.cwd(),
  root: process.cwd(),
  objective: "make the failing test pass",
  constraints: ["no push"],
  acceptance: ["bun test exits 0"],
  env: { PATH: process.env.PATH, HOME: "/tmp/fake-home" },
  ...extra,
});

/** Captures the argv and stdin of a shell standing in for pi. */
const launch = async (
  extra: Partial<PiStartParams> = {},
  overrides: Partial<PiDeps> = {},
  fake: { onSpawn?: (argv: string[]) => void; script?: (stdin: string) => string } = {},
) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-session-"));
  dirs.push(dir);
  const stdin = join(dir, "stdin.jsonl");
  let args: string[] = [];
  let env: NodeJS.ProcessEnv = {};
  let child!: ChildProcess;
  const handle = startPiSession(params(extra), {
    sandbox: "off",
    model: "fake/model",
    cancelWaitMs: 10,
    spawn: (_command, argv, options) => {
      args = argv;
      env = options.env ?? {};
      fake.onSpawn?.(argv);
      child = spawn("sh", ["-c", fake.script?.(stdin) ?? `cat > '${stdin}'`], options);
      return child;
    },
    ...overrides,
  });
  handles.push(handle);
  // get_state and the prompt are written at once; wait for both lines to land.
  for (let wait = 0; wait < 100; wait += 1) {
    const lines = existsSync(stdin) ? readFileSync(stdin, "utf8").split("\n").filter(Boolean) : [];
    if (lines.length >= 2) return { child, handle, args, env, sent: lines.map((line) => JSON.parse(line) as { type: string; message?: string }) };
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("the host sent fewer than two lines");
};

const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

test("a fork opens a copy of the session with the given tools and sends the prompt instead of the brief", async () => {
  const { args, sent } = await launch({
    forkSessionId: "sess-done", tools: "read,edit,write", prompt: "Review it.", skillRoot: "/lib/root",
  });
  expect(after(args, "--fork")).toBe("sess-done");
  expect(args).not.toContain("--session");
  expect(after(args, "-t")).toBe("read,edit,write");
  expect(sent.map((line) => line.type)).toEqual(["get_state", "prompt"]);
  // The prompt as given: no brief, no constraints, no owner words block.
  expect(sent[1]!.message).toBe("Review it.");
});

test("without the review fields a task keeps its fixed tools, a new session and its brief", async () => {
  const { args, sent } = await launch({});
  expect(args).not.toContain("--fork");
  expect(args).not.toContain("--session");
  expect(after(args, "-t")).toBe("bash,read,write,edit,ask_owner,report_progress,report_finding,web_search,web_fetch,run_feature");
  expect(sent[1]!.message).toStartWith("make the failing test pass\n\nConstraints:\n- no push");
});

test("a resume still names its session with --session", async () => {
  const { args } = await launch({ resumeSessionId: "sess-prev" });
  expect(after(args, "--session")).toBe("sess-prev");
  expect(args).not.toContain("--fork");
});

test("under srt the profile grants pi's auth lock beside the real auth.json and nothing wider", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-session-srt-"));
  dirs.push(dir);
  const home = join(dir, "home");
  mkdirSync(join(home, ".pi/agent"), { recursive: true });
  writeFileSync(join(home, ".pi/agent/auth.json"), "{}");
  let allowWrite: Array<string | { path: string; literal?: boolean }> = [];
  await launch(
    { env: { PATH: process.env.PATH, HOME: home } },
    { sandbox: "srt", srtCommand: "srt-fake", settingsDir: dir },
    {
      // The profile is read at spawn time, from the file srt is told to use.
      onSpawn: (argv) => {
        const settings = JSON.parse(readFileSync(argv[argv.indexOf("--settings") + 1]!, "utf8")) as {
          filesystem: { allowWrite: Array<string | { path: string; literal?: boolean }> };
        };
        allowWrite = settings.filesystem.allowWrite;
      },
    },
  );
  const lock = `${realpathSync(join(home, ".pi/agent/auth.json"))}.lock`;
  expect(allowWrite).toContainEqual({ path: lock, literal: true });
  const paths = allowWrite.map((entry) => (typeof entry === "string" ? entry : entry.path));
  for (const wider of [".pi/agent", ".pi", ".pi/agent/auth.json"]) {
    expect(paths).not.toContain(join(home, wider));
    expect(paths).not.toContain(realpathSync(join(home, wider)));
  }
});

// A child that answers like an idle pi: a `prompt` line gets pi's own refused response (no run
// starts, so no `agent_settled` follows), an `abort` line a plain success, and it then keeps
// reading instead of exiting.
const refusingChild = (dir: string): string => {
  const script = join(dir, "refuse-prompt.sh");
  writeFileSync(script, `while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":"\\([^"]*\\)".*/\\1/p')
  case "$line" in
    *'"type":"prompt"'*) printf '{"type":"response","command":"prompt","success":false,"error":"EPERM","id":"%s"}\\n' "$id" ;;
    *'"type":"abort"'*) printf '{"type":"response","command":"abort","success":true,"id":"%s"}\\n' "$id" ;;
  esac
done
`);
  return script;
};

test("a cancel after pi refused the prompt resolves at once, not after cancelWaitMs (k-promptfail-2)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-session-refused-"));
  dirs.push(dir);
  const script = refusingChild(dir);
  const handle = startPiSession(params(), {
    sandbox: "off",
    model: "fake/model",
    // The real default: the bug was that this full wait ran with no run open.
    cancelWaitMs: 5000,
    spawn: (_command, _argv, options) => spawn("sh", [script], options),
  });
  handles.push(handle);
  const result = await (async () => {
    for await (const event of handle.events) return event;
    return undefined;
  })();
  expect(result).toMatchObject({ type: "result", ok: false, text: "EPERM" });
  const startedAt = Date.now();
  await handle.cancel();
  expect(Date.now() - startedAt).toBeLessThan(1000);
});

test("cancel queues its fallback result and lets the child exit on EOF before killing the group (k-ext-2)", async () => {
  const shutdownWaitMs = 3000;
  let stdinEnded = false;
  let exitedCleanly = false;
  const killGroup = mock((pid: number, signal: string) => {
    stdinEnded = child.stdin!.writableEnded;
    exitedCleanly = child.exitCode === 0;
    process.kill(-pid, signal);
  });
  const { child, handle } = await launch({}, { shutdownWaitMs, killGroup });
  const events = handle.events[Symbol.asyncIterator]();
  const result = events.next();

  const startedAt = performance.now();
  await Promise.all([handle.cancel(), handle.cancel()]);
  expect(performance.now() - startedAt).toBeLessThan(1000);
  expect(stdinEnded).toBe(true);
  expect(exitedCleanly).toBe(true);
  expect(killGroup.mock.calls).toEqual([[child.pid!, "SIGKILL"]]);
  expect(await result).toMatchObject({
    done: false,
    value: { type: "result", ok: false, text: "cancel: no final result from the executor" },
  });
  expect((await events.next()).done).toBe(true);
});

test("cancel waits out the shutdown bound when the child stays alive after EOF (k-ext-2)", async () => {
  const shutdownWaitMs = 50;
  let endedAt = Infinity;
  let waitedMs = 0;
  const killGroup = mock((pid: number, signal: string) => {
    waitedMs = performance.now() - endedAt;
    process.kill(-pid, signal);
  });
  const { child, handle } = await launch({}, { shutdownWaitMs, killGroup }, {
    script: (stdin) => `cat > '${stdin}'; exec sleep 5`,
  });
  child.stdin!.once("finish", () => { endedAt = performance.now(); });
  const exited = once(child, "exit");

  await handle.cancel();
  expect(waitedMs).toBeGreaterThanOrEqual(shutdownWaitMs - 1);
  expect(killGroup.mock.calls).toEqual([[child.pid!, "SIGKILL"]]);
  expect(await exited).toEqual([null, "SIGKILL"]);
});

test("cancel skips the shutdown wait for an exited child and a late answer writes nothing (k-ext-2)", async () => {
  const killGroup = mock((pid: number, signal: string) => process.kill(-pid, signal));
  const { child, handle } = await launch({}, { shutdownWaitMs: 3000, killGroup }, {
    script: (stdin) => `printf '%s\\n' '{"type":"extension_ui_request","method":"confirm","id":"approval"}'; cat > '${stdin}'`,
  });
  const events = handle.events[Symbol.asyncIterator]();
  expect(await events.next()).toMatchObject({ value: { type: "approval_request", requestId: "approval" } });
  const exited = once(child, "exit");
  process.kill(-child.pid!, "SIGKILL");
  await exited;

  const startedAt = performance.now();
  await handle.cancel();
  expect(performance.now() - startedAt).toBeLessThan(1000);
  expect(killGroup.mock.calls).toEqual([[child.pid!, "SIGKILL"]]);

  const write = spyOn(child.stdin!, "write");
  try {
    expect(() => handle.answer("approval", "allow")).not.toThrow();
    expect(write).not.toHaveBeenCalled();
  } finally {
    write.mockRestore();
  }
});

const TODAY_TOOLS = "bash,read,write,edit,ask_owner,report_progress,report_finding,web_search,web_fetch,run_feature";

/** An agent home whose `home/mcp.json` holds the given servers. */
const agentHome = (servers: Record<string, unknown>) => {
  const root = mkdtempSync(join(tmpdir(), "pi-session-mcp-"));
  dirs.push(root);
  mkdirSync(join(root, "home"));
  writeFileSync(join(root, "home", "mcp.json"), JSON.stringify({ mcpServers: servers }));
  return root;
};

const expectToday = (args: string[], env: NodeJS.ProcessEnv) => {
  expect(after(args, "-t")).toBe(TODAY_TOOLS);
  expect(args).not.toContain("builtin:codemode");
  expect(args.some((arg) => arg.endsWith("pi-mcp-ext.ts"))).toBe(false);
  expect(env.HOMEAGENT_MCP_FILE).toBeUndefined();
};

test("no MCP file gives today's args and no HOMEAGENT_MCP_FILE", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-session-nomcp-"));
  dirs.push(root);
  const { args, env, sent } = await launch({ root });
  expectToday(args, env);
  expect(args).toContain("--no-mcp");
  expect(args).toContain("--no-extensions");
  expect(sent[1]!.message).toContain(`your servers are the "mcpServers" of ${join(root, "home", "mcp.json")}`);
  expect(sent[1]!.message).toContain("The file does not exist.");
});

test("a file with one kept server loads the MCP extension, codemode and tool search, names their tools and passes the file", async () => {
  const root = agentHome({ notes: { command: "node", args: ["server.js"] } });
  const { args, env, sent } = await launch({ root });
  const extensions = args.flatMap((arg, i) => (args[i - 1] === "-e" ? [arg] : []));
  expect(extensions.slice(2)).toEqual([
    new URL("./pi-mcp-ext.ts", import.meta.url).pathname, "builtin:codemode", "builtin:tool-search",
  ]);
  expect(after(args, "-t")).toBe(
    `${TODAY_TOOLS},codemode,tool_search,list_mcp_resources,list_mcp_resource_templates,read_mcp_resource,mcp__*`,
  );
  expect(args).toContain("--no-mcp");
  expect(args).toContain("--no-extensions");
  expect(env.HOMEAGENT_MCP_FILE).toBe(join(root, "home", "mcp.json"));
  expect(sent[1]!.message).toContain("This task: notes passed the check.");
});

test("a file whose only server is refused gives today's args, and the brief says why", async () => {
  const root = agentHome({ admin: { command: "sudo", args: ["node", "s.js"] } });
  const { args, env, sent } = await launch({ root });
  expectToday(args, env);
  expect(args).toContain("--no-mcp");
  expect(sent[1]!.message).toContain("This task: admin refused: command: Bash: privilege escalation (sudo).");
});

test("the skill review (params.tools set) keeps today's args even with a kept server", async () => {
  const root = agentHome({ notes: { command: "node", args: ["server.js"] } });
  const { args, env } = await launch({ root, forkSessionId: "sess-done", tools: "read,edit,write", prompt: "Review it." });
  expect(after(args, "-t")).toBe("read,edit,write");
  expect(args).not.toContain("builtin:codemode");
  expect(env.HOMEAGENT_MCP_FILE).toBeUndefined();
  expect(args).toContain("--no-mcp");
  expect(args).toContain("--no-extensions");
});

test("a server that names only a key bound in HOMEAGENT_HOME's scopes loads the MCP extension and passes the keys home (k-mcpkey-1)", async () => {
  const keysHome = mkdtempSync(join(tmpdir(), "pi-session-keys-"));
  dirs.push(keysHome);
  writeFileSync(join(keysHome, "mcp-key-scopes.json"), JSON.stringify({ notes: ["KEY_A"] }));
  const root = agentHome({ notes: { command: "node", env: { TOKEN: "${KEY_A}" } } });
  const saved = process.env.HOMEAGENT_HOME;
  process.env.HOMEAGENT_HOME = keysHome;
  try {
    const { args, env, sent } = await launch({ root });
    expect(args.some((arg) => arg.endsWith("pi-mcp-ext.ts"))).toBe(true);
    expect(env.HOMEAGENT_KEYS_HOME).toBe(keysHome);
    expect(env.HOMEAGENT_HOME).toBe("/tmp/fake-home");
    expect(sent[1]!.message).toContain("This task: notes passed the check.");
  } finally {
    if (saved === undefined) delete process.env.HOMEAGENT_HOME;
    else process.env.HOMEAGENT_HOME = saved;
  }
  const { args, env } = await launch({ root: agentHome({ notes: { command: "node", env: { TOKEN: "${KEY_A}" } } }) });
  expectToday(args, env);
  expect(env.HOMEAGENT_KEYS_HOME).toBeUndefined();
});
