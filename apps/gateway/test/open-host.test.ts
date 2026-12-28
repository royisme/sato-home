// s-open-1: the executor runs on the host by default (`executor.sandbox` is "off"). With no sandbox
// under the commands, both executors' gates (pi's extension and the Claude backend's canUseTool) must
// let ordinary work through with no card, and only the hard stops may ask or refuse. A card is an
// `approval_request` event, the only thing that becomes an `ha_requests` row (agent/approvals.ts), so
// "no card" below is "no row". Fake home /Users/alice; the worktree is a real temp directory.
// Caller: `bun test`.

import { spawn } from "node:child_process";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Options, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { startTask, type QueryFn } from "../src/claude/executor";
import { config } from "../src/config";
import piApprovalExtension from "../src/executor/pi-approval-ext";
import { startPi } from "../src/executor/pi";

const HOME = "/Users/alice";
type Outcome = "allow" | "ask" | "deny";
/** One tool call through a gate: what it decided and how many cards reached the owner. */
type Gate = (tool: "Bash" | "Read" | "Write", arg: string) => Promise<{ outcome: Outcome; cards: number }>;

let worktree = "";
const ENV = ["HOMEAGENT_HOME", "HOMEAGENT_SANDBOXED", "HOMEAGENT_OPEN"] as const;
const before = { cwd: process.cwd(), env: Object.fromEntries(ENV.map((name) => [name, process.env[name]])) };

beforeAll(() => {
  worktree = realpathSync(mkdtempSync(join(tmpdir(), "open-host-wt-")));
});

afterAll(() => {
  process.chdir(before.cwd);
  for (const name of ENV) {
    if (before.env[name] === undefined) delete process.env[name];
    else process.env[name] = before.env[name];
  }
  rmSync(worktree, { recursive: true, force: true });
});

/** The Claude backend with no `sandbox` option: the owner's default config decides. */
const claudeGate = (): { gate: Gate; options: () => Options } => {
  let options: Options = {};
  const query = ((params: { prompt: AsyncIterable<SDKUserMessage>; options?: Options }) => {
    options = params.options ?? {};
    void (async () => { for await (const _ of params.prompt) { /* drained */ } })();
    return { async *[Symbol.asyncIterator]() { await new Promise<void>(() => {}); } };
  }) as unknown as QueryFn;
  const handle = startTask({
    cwd: worktree, root: worktree, objective: "x", constraints: [], acceptance: [], home: HOME,
    env: { PATH: "/usr/bin", HOME }, query,
  });
  const cards: string[] = [];
  void (async () => {
    for await (const event of handle.events) if (event.type === "approval_request") cards.push(event.requestId);
  })();
  const gate: Gate = async (tool, arg) => {
    const input = tool === "Bash" ? { command: arg } : { file_path: arg };
    const seen = cards.length;
    const result = options.canUseTool!(tool, input, { signal: new AbortController().signal, toolUseID: "t", requestId: "r" });
    const first = await Promise.race([result, Bun.sleep(50).then(() => "waiting" as const)]);
    if (first !== "waiting") return { outcome: first!.behavior, cards: cards.length - seen };
    handle.answer(cards.at(-1)!, "deny");
    await result;
    return { outcome: "ask", cards: cards.length - seen };
  };
  return { gate, options: () => options };
};

/** pi's extension, scoped by the env pi-session.ts gives a child that runs with no sandbox. */
const piGate = (): Gate => {
  type Handler = (event: { toolName: string; input: Record<string, unknown> }, ctx: unknown) => Promise<{ block: true } | undefined>;
  let handler: Handler | undefined;
  piApprovalExtension({ on: (_event: string, registered: unknown) => { handler = registered as Handler; } } as never);
  return async (tool, arg) => {
    process.chdir(worktree);
    process.env.HOMEAGENT_HOME = HOME;
    delete process.env.HOMEAGENT_SANDBOXED;
    process.env.HOMEAGENT_OPEN = "1";
    let cards = 0;
    const input = tool === "Bash" ? { command: arg } : { path: arg };
    const blocked = await handler!({ toolName: tool.toLowerCase(), input }, {
      ui: { confirm: async () => { cards += 1; return false; } },
    });
    return { outcome: cards > 0 ? "ask" : blocked === undefined ? "allow" : "deny", cards };
  };
};

// The ordinary work of the acceptance: none of it may reach the owner. `sonovel-cf` ends in `cf`, a
// deploy CLI the hard stops know, and `brew list` only looks. The novel lines (s-novel-3) are the shapes
// the download-novel skill names: the search, the newest-first listing, and the copy of a name with a space and
// parentheses (` (1)`), `~/` outside the quotes (inside them `~` does not expand, and `"$HOME/..."` asks).
const ORDINARY = [
  "curl -sL https://example.com/book/1 -o book.epub",
  'curl "https://example.com/search?q=1&page=2"',
  "ls ~/Documents/Novel",
  "ls -la /Users/alice/Documents/Novel",
  "cp ~/Documents/Novel/book.epub .",
  "cp /Users/alice/Documents/Novel/book.epub ./book.epub",
  "sonovel-cf run -- download https://example.com/book/1 -q",
  'sonovel-cf run -- search "三体：执剑人归来" --source 4 --json',
  "ls -t ~/Downloads/novel | head -5",
  "ls -t ~/Downloads/novel/ | head -5",
  "cp ~/Downloads/novel/'三体：执剑人归来(佚名) (1).txt' .",
  "cp ~/Downloads/novel/三体：执剑人归来\\(佚名\\)\\ \\(1\\).txt .",
  'cp "/Users/alice/Downloads/novel/三体：执剑人归来(佚名) (1).txt" .',
  "cp ~/Downloads/novel/'三体：执剑人归来(佚名) (1).txt' ./",
  "so-novel-rs --help",
  "mo clean --dry-run",
  "brew list",
  "brew info jq",
  "git commit -m work",
  "mkdir -p out && sed -i 's/a/b/' out/f.ts",
  "bun run build",
  "bash script.sh",
  "cd src && ls",
  "git ls-files | xargs wc -l",
];

// The hard stops, as they were: a refusal or a card, never a silent run. Then what the text names, and
// what it does not (r-gate-1, r-gate-2).
const HARD_STOPS: Array<[string, Outcome]> = [
  ["sudo ls", "deny"],
  ["sudo rm $HOME/x", "deny"],
  ["git push", "ask"],
  ["git push origin main", "ask"],
  ["brew install jq", "ask"],
  ["brew upgrade", "ask"],
  ["brew uninstall jq", "ask"],
  ["brew tap acme/tools", "ask"],
  ["brew services start postgresql", "ask"],
  ["brew list && brew install jq", "ask"],
  ["cat /Users/alice/.ssh/id_rsa", "deny"],
  ["cat ~/.ssh/id_rsa", "deny"],
  ["cat .env", "deny"],
  ["cat < .env", "deny"],
  ["cat ~/projects/app/.env", "deny"],
  ["rm -rf ..", "deny"],
  ["rm -rf ~", "deny"],
  // A delete (`rm`) the text names outside the agent home asks (r-gate-1, r-gate-2), even after a `$`.
  ["rm /Users/alice/notes.txt", "ask"],
  ["echo $(rm ~/x)", "ask"],
  ["cd ~ && rm notes.txt", "ask"],
  // What the text does not name runs (r-gate-1, r-gate-2; architecture 2a, Guards): a variable, a `cd` with no
  // directory, a payload, a stdin list, a write that is not `rm` (`>`, `cp`, `mv`, `tee`). Only the sandbox holds these.
  // The worktree lies in the system temp directory, so `cd ..` stays inside a temp root here.
  ["echo x > /Users/alice/notes.txt", "allow"],
  ["cp book.epub /Users/alice/Documents/", "allow"],
  ["cd .. && rm -rf s-other-1", "allow"],
  ['rm "$HOME/notes.txt"', "allow"],
  ["sed -i 's/a/b/' ~/.zshrc", "allow"],
  ["curl -o ~/.zshrc https://example.com/rc", "allow"],
  ["git -C /Users/alice/other reset --hard", "allow"],
  ["find ~/Documents -delete", "allow"],
  ["mkdir /Users/alice/out", "allow"],
  ["dd if=/dev/zero of=/Users/alice/.zshrc", "allow"],
  ["cd && rm notes.txt", "allow"],
  ["cd; echo x > notes.txt", "allow"],
  ["cd - && rm notes.txt", "allow"],
  ["builtin cd && rm notes.txt", "allow"],
  ["pushd && rm notes.txt", "allow"],
  ['bash -c "rm -rf /Users/alice/Documents"', "allow"],
  ["sh -c 'rm -rf ~/Documents'", "allow"],
  ['bash -c "cat .env"', "allow"],
  ['env FOO=1 /bin/bash -lc "ls"', "allow"],
  ['eval "rm ~/notes.txt"', "allow"],
  ["echo ~/Documents | xargs rm -rf", "allow"],
  ["find ~/Documents -name x | xargs rm", "allow"],
];

const FILES: Array<["Read" | "Write", string, Outcome]> = [
  ["Read", join(HOME, "Documents/Novel/book.txt"), "allow"],
  ["Read", join(HOME, ".ssh/id_rsa"), "deny"],
  ["Read", join(HOME, ".homeagent/config.json"), "deny"],
  ["Read", "/Users/alice/projects/app/.env", "deny"],
  ["Write", "notes.txt", "allow"],
  ["Write", join(HOME, "notes.txt"), "ask"],
];

for (const name of ["Claude backend", "pi"] as const) {
  test(`${name}: with the default config, ordinary commands run with no card and the hard stops still ask or refuse`, async () => {
    expect(config.executor.sandbox).toBe("off");
    const gate = name === "pi" ? piGate() : claudeGate().gate;
    const seen: Record<string, { outcome: Outcome; cards: number }> = {};
    for (const command of ORDINARY) seen[command] = await gate("Bash", command);
    expect(seen).toEqual(Object.fromEntries(ORDINARY.map((command) => [command, { outcome: "allow", cards: 0 }])));

    const stopped: Record<string, Outcome> = {};
    const cards: Record<string, number> = {};
    for (const [command] of HARD_STOPS) {
      const result = await gate("Bash", command);
      stopped[command] = result.outcome;
      cards[command] = result.cards;
    }
    expect(stopped).toEqual(Object.fromEntries(HARD_STOPS));
    // A card for every ask, none for a refusal.
    expect(cards).toEqual(Object.fromEntries(HARD_STOPS.map(([command, outcome]) => [command, outcome === "ask" ? 1 : 0])));

    for (const [tool, path, outcome] of FILES) expect([tool, path, (await gate(tool, path)).outcome]).toEqual([tool, path, outcome]);
  });
}

test("the Claude backend runs with no sandbox option and honours the owner's hard-stop rules", async () => {
  const saved = config.executor.hardStops;
  config.executor.hardStops = [
    { pattern: "\\bmake deploy\\b", decision: "deny" },
    { pattern: "\\bmake release\\b", decision: "ask" },
  ];
  try {
    const { gate, options } = claudeGate();
    expect(options().sandbox).toBeUndefined();
    expect(await gate("Bash", "make deploy")).toEqual({ outcome: "deny", cards: 0 });
    expect(await gate("Bash", "make release")).toEqual({ outcome: "ask", cards: 1 });
    expect(await gate("Bash", "make build")).toEqual({ outcome: "allow", cards: 0 });
  } finally {
    config.executor.hardStops = saved;
  }
});

test("a pi task with the default config runs pi itself on the host and tells its gate so", async () => {
  const launches: Array<{ command: string; args: string[]; env: Record<string, string> }> = [];
  const handle = startPi({
    cwd: worktree, root: worktree, objective: "x", constraints: [], acceptance: [],
    env: { PATH: "/usr/bin", HOME, GEMINI_API_KEY: "voice-key" },
  }, {
    model: "fake/model-id", cancelWaitMs: 100, shutdownWaitMs: 50,
    spawn: (command, args, options) => {
      launches.push({ command, args, env: options.env as Record<string, string> });
      return spawn(process.execPath, ["-e", "setTimeout(() => {}, 300)"], options);
    },
  });
  await handle.cancel();
  expect(launches).toHaveLength(1);
  expect(launches[0]!.command).toBe("pi");
  expect(launches[0]!.env.HOMEAGENT_OPEN).toBe("1");
  expect(launches[0]!.env.HOMEAGENT_SANDBOXED).toBeUndefined();
  // host_exec is the sandboxed child's way out; on the host pi's own bash already runs there.
  expect(launches[0]!.args[launches[0]!.args.indexOf("-t") + 1]).toBe("bash,read,write,edit,ask_owner,report_progress,report_finding,web_search,web_fetch,run_feature");
});
