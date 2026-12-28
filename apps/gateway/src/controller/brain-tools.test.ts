// Purpose: the brain's four pi tools resolve each path once with the injected home, pass the shared gate before anything opens, keep the shell free of inherited variables, and stop on timeout or abort; a thrown call keeps the output it printed, and the four path forms `@~`, `..`, and a symlink read or written are refused (k-toolthrow-1), all without a model.
import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolCall } from "@earendil-works/pi-ai";
import { createRegistry } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { capOf } from "../agent/dream-policy";
import { workDirOf } from "../agent/layout";
import { PERSONA_CAP, PERSONA_FILES, loadPersona } from "../agent/persona";
import { noteList } from "../agent/tool-notes";
import { decide } from "../claude/policy";
import { guardServer } from "../executor/mcp-load";
import type { Conv } from "../coordinator/journal";
import { createThreads } from "../coordinator/threads";
import { openDb } from "../db/open";
import { createToolRuntime, type CallResult, type TurnTools } from "./tool-runtime";
import { BASH_TIMEOUT_SECONDS, brainScope, type BrainToolsDeps } from "./brain-tools";

// A temp home is injected through deps (realpathSync: macOS /var is /private/var); process.env.HOME
// is never set, because Bun's node:os homedir() ignores it and the product passes no home either.
const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** A turn of Telegram, or of the thread of this name when one is given. */
async function turnOf(brain: BrainToolsDeps, signal?: AbortSignal, thread?: string) {
  const db = await openDb(":memory:");
  try {
    const threads = createThreads(db.database);
    // A thread's call carries a conversation id only when the thread has its row (coordinator/threads.ts).
    let conv: Conv = "telegram";
    if (thread !== undefined) {
      const opened = await threads.open(thread, db.database);
      opened.apply();
      conv = opened.conv;
    }
    const runtime = createToolRuntime({
      openQuestions: async () => new Map(),
      registry: createRegistry(), threads, rootDeferred: async () => [],
      createTask: () => Promise.reject(new Error("no task in this test")), brain,
    });
    return await runtime.forTurn(conv, 1, signal);
  } finally {
    await db.close();
  }
}

async function fixture(executor: BrainToolsDeps["executor"] = { sandbox: "off", hardStops: [] }, signal?: AbortSignal, thread?: string) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "brain-tools-")));
  directories.push(directory);
  const root = join(directory, "run");
  const homePath = join(directory, "home");
  mkdirSync(root);
  mkdirSync(homePath);
  const home = realpathSync(homePath);
  // The turn's work directory is the one k-rundir-2 chooses for its conversation.
  const workDir = workDirOf(root, thread);
  return { directory, root, home, workDir, turn: await turnOf({ root, executor, home }, signal, thread) };
}

const run = (turn: TurnTools, name: string, args: ToolCall["arguments"]) =>
  turn.run({ type: "toolCall", id: "brain-call", name, arguments: args }, 1);
const text = (result: CallResult) => result.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");

test("a protected home read returns the gate's reason without opening the file", async () => {
  const { root, home, turn } = await fixture();
  const path = join(home, ".homeagent", "env.json");
  mkdirSync(join(home, ".homeagent"));
  writeFileSync(path, "private fixture data");
  const opened = spyOn(NodeExecutionEnv.prototype, "openBinaryReader");
  try {
    const result = await run(turn, "read", { path });
    const verdict = decide("Read", { file_path: path }, { root, cwd: root, home, open: true });
    expect(verdict.decision).toBe("deny");
    expect(result.isError).toBe(true);
    expect(text(result)).toBe(verdict.reason);
    expect(opened).not.toHaveBeenCalled();
  } finally {
    opened.mockRestore();
  }
});

test.each(["tilde", "at", "file URL", "shell rc", "bare tilde"])("pi's %s path expansion resolves against the injected home and is refused before anything opens", async (form) => {
  const { root, home, turn } = await fixture();
  const secret = join(home, ".homeagent", "env.json");
  mkdirSync(join(home, ".homeagent"));
  writeFileSync(secret, "private fixture data");
  const cases = {
    tilde: { tool: "read", path: "~/.homeagent/env.json", absolute: secret },
    at: { tool: "read", path: `@${secret}`, absolute: secret },
    "file URL": { tool: "read", path: `file://${secret}`, absolute: secret },
    "shell rc": { tool: "write", path: "~/.zshrc", absolute: join(home, ".zshrc") },
    "bare tilde": { tool: "write", path: "~", absolute: home },
  };
  const entry = cases[form as keyof typeof cases];
  const opened = spyOn(NodeExecutionEnv.prototype, "openBinaryReader");
  const written = spyOn(NodeExecutionEnv.prototype, "writeFile");
  try {
    const result = await run(turn, entry.tool, { path: entry.path, ...(entry.tool === "write" ? { content: "not written" } : {}) });
    const verdict = decide(entry.tool === "read" ? "Read" : "Write", { file_path: entry.absolute }, { root, cwd: root, home, open: true });
    expect(verdict.decision).not.toBe("allow");
    expect(result.isError).toBe(true);
    expect(text(result)).toContain(verdict.reason);
    expect(text(result)).toContain(entry.absolute);
    expect(opened).not.toHaveBeenCalled();
    expect(written).not.toHaveBeenCalled();
    expect(existsSync(join(root, "~"))).toBe(false);
    expect(existsSync(join(root, "@"))).toBe(false);
    expect(existsSync(join(home, ".zshrc"))).toBe(false);
    expect(readFileSync(secret, "utf8")).toBe("private fixture data");
  } finally {
    opened.mockRestore();
    written.mockRestore();
  }
});

// Purpose: the three path forms the gate was never probed with — `@~`, a `..` climb out of the work directory to
// the fixture's home, and a symlink inside the run directory read or written — are refused by the gate with its
// reason and the real path, and nothing is opened or written (k-toolthrow-1).
test.each(["at tilde", "dot dot", "symlink read", "symlink write"])("the %s path form is refused by the gate before anything opens", async (form) => {
  const { directory, root, home, turn } = await fixture();
  const secret = join(home, ".homeagent", "env.json");
  mkdirSync(join(home, ".homeagent"));
  writeFileSync(secret, "private fixture data");
  const link = join(root, "link.json");
  symlinkSync(secret, link);
  const outside = join(directory, "outside.txt");
  const outLink = join(root, "out-link.txt");
  symlinkSync(outside, outLink);
  const cases = {
    "at tilde": { tool: "read", path: "@~/.homeagent/env.json", absolute: secret },
    // k-rundir-2: a relative path starts in the work directory `<root>/workspace`, one level inside the run
    // directory, so the climb from there to the run directory's sibling `home` is two levels up.
    "dot dot": { tool: "read", path: "../../home/.homeagent/env.json", absolute: secret },
    "symlink read": { tool: "read", path: link, absolute: secret },
    "symlink write": { tool: "write", path: outLink, absolute: outside },
  };
  const entry = cases[form as keyof typeof cases];
  const opened = spyOn(NodeExecutionEnv.prototype, "openBinaryReader");
  const written = spyOn(NodeExecutionEnv.prototype, "writeFile");
  try {
    const result = await run(turn, entry.tool, { path: entry.path, ...(entry.tool === "write" ? { content: "not written" } : {}) });
    const verdict = decide(entry.tool === "read" ? "Read" : "Write", { file_path: entry.absolute }, { root, cwd: root, home, open: true });
    expect(verdict.decision).not.toBe("allow");
    expect(result.isError).toBe(true);
    expect(text(result)).toContain(verdict.reason);
    expect(text(result)).toContain(entry.absolute);
    expect(opened).not.toHaveBeenCalled();
    expect(written).not.toHaveBeenCalled();
    expect(existsSync(outside)).toBe(false);
    expect(readFileSync(secret, "utf8")).toBe("private fixture data");
  } finally {
    opened.mockRestore();
    written.mockRestore();
  }
});

// Purpose: a Unicode space in the path is read as an ordinary space — normalizeToolPath
// (controller/brain-tools.ts:48-57) folds it to one space, so the file written as `a b.txt` opens (k-toolthrow-1).
test("a Unicode space in the path is read as an ordinary space", async () => {
  const { workDir, turn } = await fixture();
  writeFileSync(join(workDir, "a b.txt"), "space kept\n");
  const result = await run(turn, "read", { path: "a\u00A0b.txt" });
  expect(result.isError).toBe(false);
  expect(text(result)).toBe("space kept\n");
});

test("with no home given the real homedir expands ~ and the gate still refuses the key file", async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "brain-tools-")));
  directories.push(directory);
  const root = join(directory, "run");
  mkdirSync(root);
  const turn = await turnOf({ root, executor: { sandbox: "off", hardStops: [] } });;
  const result = await run(turn, "read", { path: "~/.homeagent/env.json" });
  expect(result.isError).toBe(true);
  expect(text(result)).toContain(join(homedir(), ".homeagent", "env.json"));
});

test("a write outside the run directory is refused with start_task and creates no file", async () => {
  const { directory, root, home, turn } = await fixture();
  const path = join(directory, "outside.txt");
  const result = await run(turn, "write", { path, content: "not written" });
  expect(result.isError).toBe(true);
  expect(text(result)).toContain(decide("Write", { file_path: path }, { root, cwd: root, home, open: true }).reason);
  expect(text(result)).toContain("A turn cannot ask the owner; a task can (start_task).");
  expect(existsSync(path)).toBe(false);
});

// Purpose: the brain refuses a new note whose list entry crosses the cap, before any file is written.
test("brain writes cannot grow the tool-note list beyond its brief cap", async () => {
  const { root, turn } = await fixture();
  const dir = join(root, "skill-lib/tool-notes");
  mkdirSync(dir, { recursive: true });
  for (let i = 0; i < 26; i++) writeFileSync(join(dir, `n${i}.md`), `# ${"x".repeat(141)}`);
  const path = join(dir, "new.md");
  const content = `# ${"y".repeat(150)}`;
  const after = noteList(dir, { name: "new.md", text: content }).join("\n").length;
  expect(noteList(dir).join("\n").length).toBeLessThanOrEqual(4000);
  expect(after).toBeGreaterThan(4000);
  const result = await run(turn, "write", { path, content });
  expect(result.isError).toBe(true);
  expect(text(result)).toBe(`The tool-notes list in every task's brief would be ${after} characters; its cap is 4000. Nothing was written.`);
  expect(existsSync(path)).toBe(false);
});

test("relative read, write and edit land in the turn's work directory and keep pi's results", async () => {
  const { root, workDir, turn } = await fixture();
  // Through turnOf (forTurn("telegram", ...)) the work directory is <root>/workspace.
  expect(workDir).toBe(join(root, "workspace"));
  const written = await run(turn, "write", { path: "note.txt", content: "before\n" });
  expect(written).toEqual({ isError: false, content: [{ type: "text", text: `Successfully wrote to ${join(workDir, "note.txt")}` }] });
  expect(readFileSync(join(workDir, "note.txt"), "utf8")).toBe("before\n");
  expect(text(await run(turn, "read", { path: "note.txt" }))).toBe("before\n");
  const edited = await run(turn, "edit", { path: "note.txt", edits: [{ oldText: "before", newText: "after" }] });
  expect(edited.isError).toBe(false);
  expect(text(edited)).toBe(`Successfully replaced 1 block(s) in ${join(workDir, "note.txt")}.`);
  expect(readFileSync(join(workDir, "note.txt"), "utf8")).toBe("after\n");
  // No file of that name appears in the run directory root.
  expect(existsSync(join(root, "note.txt"))).toBe(false);
  const listed = await run(turn, "bash", { command: "pwd" });
  expect(listed.isError).toBe(false);
  expect(text(listed).trim()).toBe(workDir);
});

// Purpose: a thread's turn works in workspace/<name>/, and the gate's root stays the run directory (k-rundir-2).
test("a thread's brain tools start in the thread's own work directory, and a path outside the root is still refused", async () => {
  const { directory, root, workDir, turn } = await fixture(undefined, undefined, "法语");
  expect(workDir).toBe(join(root, "workspace", "法语"));
  const written = await run(turn, "write", { path: "note.txt", content: "in the thread\n" });
  expect(written).toEqual({ isError: false, content: [{ type: "text", text: `Successfully wrote to ${join(workDir, "note.txt")}` }] });
  expect(readFileSync(join(workDir, "note.txt"), "utf8")).toBe("in the thread\n");
  const listed = await run(turn, "bash", { command: "pwd" });
  expect(text(listed).trim()).toBe(workDir);
  const outside = join(directory, "outside.txt");
  const refused = await run(turn, "write", { path: outside, content: "not written" });
  expect(refused.isError).toBe(true);
  expect(existsSync(outside)).toBe(false);
});

test("a brain shell receives only PATH, HOME, TMPDIR and LANG from the process", async () => {
  const previous = process.env.BRAIN_TOOLS_CANARY;
  process.env.BRAIN_TOOLS_CANARY = "brain-canary-value";
  try {
    const { turn } = await fixture();
    expect(process.env.PATH).toBeTruthy();
    const path = await run(turn, "bash", { command: 'echo "$PATH"' });
    expect(path.isError).toBe(false);
    expect(text(path).trim()).toBe(process.env.PATH!);
    const result = await run(turn, "bash", { command: 'echo "${BRAIN_TOOLS_CANARY-unset}"' });
    expect(result.isError).toBe(false);
    expect(text(result).trim()).toBe("unset");
    const prepare = spyOn(NodeExecutionEnv.prototype, "exec");
    try {
      await run(turn, "bash", { command: "true" });
      const options = prepare.mock.calls[0]?.[1];
      expect(options?.inheritEnv).toBe(false);
      expect(options?.env).toEqual(Object.fromEntries(["PATH", "HOME", "TMPDIR", "LANG"].flatMap((name) =>
        process.env[name] === undefined ? [] : [[name, process.env[name]]],
      )));
    } finally {
      prepare.mockRestore();
    }
  } finally {
    if (previous === undefined) delete process.env.BRAIN_TOOLS_CANARY;
    else process.env.BRAIN_TOOLS_CANARY = previous;
  }
});

test("a nonzero bash exit returns its output and the rendered exit_code diagnostic as an error result", async () => {
  const { turn } = await fixture();
  const result = await run(turn, "bash", { command: "echo before-exit; exit 7" });
  expect(result).toEqual({ isError: true, content: [
    { type: "text", text: "before-exit\n" },
    { type: "text", text: "<harness>\n[error] Command exited with code 7\n</harness>" },
  ] });
});

test("bash caps an explicit 600 second timeout at 10 seconds", async () => {
  const { turn } = await fixture();
  const start = performance.now();
  const result = await run(turn, "bash", { command: "sleep 30", timeout: 600 });
  expect(result.isError).toBe(true);
  expect(text(result)).toContain("Command timed out after 10 seconds");
  expect(performance.now() - start).toBeGreaterThanOrEqual(9000);
  expect(performance.now() - start).toBeLessThan(13000);
}, 15000);

// Purpose: a thrown call settles as pi's harness settles it — the error's note after the output it printed, never
// in place of it (k-toolthrow-1).
test("a bash timeout settles as an error result that keeps the output printed before it", async () => {
  const { turn } = await fixture();
  const result = await run(turn, "bash", { command: "printf before-timeout; sleep 30", timeout: 1 });
  expect(result).toEqual({ isError: true, content: [
    { type: "text", text: "before-timeout" },
    { type: "text", text: "<harness>\n[error] Command timed out after 1 seconds\n</harness>" },
  ] });
});

test("an aborted signal stops a running bash process and its delayed write", async () => {
  const abort = new AbortController();
  const { workDir, turn } = await fixture({ sandbox: "off", hardStops: [] }, abort.signal);
  const started = join(workDir, "started");
  const child = run(turn, "bash", { command: "touch started; sleep 30; touch completed" });
  try {
    const deadline = performance.now() + 2000;
    while (!existsSync(started) && performance.now() < deadline) await Bun.sleep(10);
    expect(existsSync(started)).toBe(true);
    const start = performance.now();
    abort.abort();
    const result = await child;
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("aborted");
    expect(performance.now() - start).toBeLessThan(2000);
    expect(existsSync(join(workDir, "completed"))).toBe(false);
  } finally {
    abort.abort();
    await child;
  }
});

test("srt settings use the strict host gate: rm is refused and the file remains", async () => {
  const { root, home, workDir, turn } = await fixture({ sandbox: "srt", hardStops: [] });
  writeFileSync(join(workDir, "keep.txt"), "keep");
  const result = await run(turn, "bash", { command: "rm keep.txt" });
  const verdict = decide("Bash", { command: "rm keep.txt" }, { root, cwd: workDir, home });
  expect(verdict.decision).toBe("ask");
  expect(result.isError).toBe(true);
  expect(text(result)).toContain(verdict.reason);
  expect(text(result)).toContain("start_task");
  expect(readFileSync(join(workDir, "keep.txt"), "utf8")).toBe("keep");
});

test("srt settings enforce owner hard stops before the read-only allowlist", async () => {
  const { workDir, turn } = await fixture({ sandbox: "srt", hardStops: [{ pattern: "cat", decision: "deny" }] });
  writeFileSync(join(workDir, "note.txt"), "not opened");
  const executed = spyOn(NodeExecutionEnv.prototype, "exec");
  try {
    const result = await run(turn, "bash", { command: "cat note.txt" });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("the owner refused this command");
    expect(executed).not.toHaveBeenCalled();
  } finally {
    executed.mockRestore();
  }
});

test("the owner's hard stops reach decide before bash starts", async () => {
  const { root, turn } = await fixture({ sandbox: "off", hardStops: [{ pattern: "touch", decision: "deny" }] });
  const result = await run(turn, "bash", { command: "touch forbidden" });
  expect(result.isError).toBe(true);
  expect(text(result)).toContain("the owner refused this command");
  expect(existsSync(join(root, "forbidden"))).toBe(false);
  expect(existsSync(join(root, "workspace", "forbidden"))).toBe(false);
});

test("brainScope with sandbox unset lets guardServer keep an npx -y entry and exports the 10 s timeout bound (k-brainmcp-1)", () => {
  expect(BASH_TIMEOUT_SECONDS).toBe(10);
  const scope = brainScope({ root: "/Users/alice/agent", home: "/Users/alice", executor: { hardStops: [] } });
  expect(scope.open).toBe(true);
  expect(scope.cwd).toBe("/Users/alice/agent");
  expect(guardServer("pkg", { command: "npx", args: ["-y", "@example/mcp-server"] }, scope)).toEqual({ ok: true });
});

// Purpose: the brain's write and edit tools enforce persona file and core caps before writing to disk, allow trimming oversized files, exempt daily notes and workspace files, and resolve symlinks and fuzzy edits (d-braincap-1).
test("brain write and edit enforce home/ caps, allow trimming, and exempt daily notes and workspace files", async () => {
  const { root, turn } = await fixture();
  const homeDir = join(root, "home");
  mkdirSync(join(homeDir, "memory"), { recursive: true });
  mkdirSync(join(homeDir, "threads"), { recursive: true });
  mkdirSync(join(homeDir, "bots"), { recursive: true });
  symlinkSync("home", join(root, "persona"));
  const written = spyOn(NodeExecutionEnv.prototype, "writeFile");
  try {
    // Core files, topic, thread and bot files are refused before writeFile runs.
    for (const file of [...PERSONA_FILES, "memory/topic.md", "threads/法语.md", "bots/fox.md"]) {
      const cap = capOf(file)!;
      const targetPath = join(homeDir, file);
      const refused = await run(turn, "write", { path: targetPath, content: "x".repeat(cap + 1) });
      expect(refused.isError).toBe(true);
      expect(text(refused)).toBe(`${file} would be ${cap + 1} characters (now 0); its cap is ${cap}. Nothing was written.`);
      expect(existsSync(targetPath)).toBe(false);
    }

    // Symlink through persona/ and workspace link to home/SOUL.md cannot bypass the cap.
    const soulCap = capOf("SOUL.md")!;
    const workspaceLink = join(root, "workspace", "soul-alias.md");
    symlinkSync("../home/SOUL.md", workspaceLink);
    for (const alias of [join(root, "persona", "SOUL.md"), workspaceLink]) {
      const refused = await run(turn, "write", { path: alias, content: "x".repeat(soulCap + 1) });
      expect(refused.isError).toBe(true);
      expect(text(refused)).toBe(`SOUL.md would be ${soulCap + 1} characters (now 0); its cap is ${soulCap}. Nothing was written.`);
      expect(existsSync(join(homeDir, "SOUL.md"))).toBe(false);
    }
    expect(written).not.toHaveBeenCalled();

    // Daily notes, ordinary workspace files and uncapped files stay writable past topic caps.
    const large = "y".repeat(capOf("memory/topic.md")! + 2000);
    expect((await run(turn, "write", { path: join(homeDir, "memory/2026-12-26.md"), content: large })).isError).toBe(false);
    expect((await run(turn, "write", { path: "draft.md", content: large })).isError).toBe(false);
    expect((await run(turn, "write", { path: join(homeDir, "README.md"), content: large })).isError).toBe(false);

    // Edit refuses growth past the single-file cap (including via CRLF/fuzzy match) and allows trimming.
    const soulPath = join(homeDir, "SOUL.md");
    const over = "line\r\n" + "u".repeat(200) + "a".repeat(soulCap - 106);
    writeFileSync(soulPath, over);
    written.mockClear();
    const grown = await run(turn, "edit", { path: soulPath, edits: [{ oldText: "line", newText: "longer line" }] });
    expect(grown.isError).toBe(true);
    expect(text(grown)).toBe(`SOUL.md would be ${over.length + 7} characters (now ${over.length}); its cap is ${soulCap}. Nothing was written.`);
    expect(readFileSync(soulPath, "utf8")).toBe(over);
    expect(written).not.toHaveBeenCalled();

    const trimmed = await run(turn, "edit", { path: soulPath, edits: [{ oldText: "u".repeat(200), newText: "b" }] });
    expect(trimmed.isError).toBe(false);
    expect(readFileSync(soulPath, "utf8")).toHaveLength(over.length - 199);

    // Fuzzy edit (curly quote matched by ASCII quote) is caught against the real bytes bound for disk.
    const fuzzy = `don\u2019t\n${"z".repeat(soulCap - 6)}`;
    writeFileSync(soulPath, fuzzy);
    written.mockClear();
    const fuzzyRefused = await run(turn, "edit", { path: soulPath, edits: [{ oldText: "don't", newText: "do not grow" }] });
    expect(fuzzyRefused.isError).toBe(true);
    expect(text(fuzzyRefused)).toBe(`SOUL.md would be ${fuzzy.length + 6} characters (now ${fuzzy.length}); its cap is ${soulCap}. Nothing was written.`);
    expect(readFileSync(soulPath, "utf8")).toBe(fuzzy);
    expect(written).not.toHaveBeenCalled();

    // Loaded core total cap refuses growing OPEN.md when the five core files cross PERSONA_CAP.
    for (const file of PERSONA_FILES) writeFileSync(join(homeDir, file), "x".repeat(capOf(file)!));
    const openPath = join(homeDir, "OPEN.md");
    writeFileSync(openPath, "o".repeat(1000));
    let beforeTotal = 0;
    loadPersona(homeDir, (_stage, fields) => { beforeTotal = fields!.length as number; });
    expect(beforeTotal).toBeGreaterThan(PERSONA_CAP);
    written.mockClear();
    const totalRefused = await run(turn, "write", { path: openPath, content: "o".repeat(1001) });
    expect(totalRefused.isError).toBe(true);
    expect(text(totalRefused)).toBe(`the loaded core would be ${beforeTotal + 1} characters (now ${beforeTotal}); its cap is ${PERSONA_CAP}. Nothing was written.`);
    expect(readFileSync(openPath, "utf8")).toHaveLength(1000);
    expect(written).not.toHaveBeenCalled();

    const totalTrimmed = await run(turn, "write", { path: openPath, content: "o".repeat(950) });
    expect(totalTrimmed.isError).toBe(false);
    expect(readFileSync(openPath, "utf8")).toHaveLength(950);
  } finally {
    written.mockRestore();
  }
});
