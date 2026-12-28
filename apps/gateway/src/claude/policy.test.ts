// Purpose: the policy allows reads and writes inside the agent home, asks outside it and refuses keys and writes that leave it.
import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decide, type Scope, type Verdict } from "./policy";
import { secret, target } from "./scope";

const worktree = "/repo/wt";
const home = "/home/owner";

/** An injected realpath: the map's links resolve, everything else is already real. */
const scope = (links: Record<string, string> = {}): Scope => ({
  root: worktree,
  cwd: worktree,
  home,
  realpath: (path) => links[path] ?? path,
});

const file = (path: string) => ({ file_path: path });
const bash = (command: string) => ({ command });
const verdict = (result: Verdict) => result.decision;

test("reads, writes and edits inside the agent home run without asking", () => {
  const inside = [
    "src/a.ts",
    "./src/a.ts",
    `${worktree}/src/a.ts`,
    "test/new-file.test.ts",
    ".github/workflows/ci.yml",
    worktree,
  ];
  for (const tool of ["Read", "Write", "Edit"]) {
    for (const path of inside) {
      const result = decide(tool, file(path), scope());
      expect([tool, path, verdict(result)]).toEqual([tool, path, "allow"]);
    }
  }
});

test("paths outside the agent home ask", () => {
  const outside = ["/etc/hosts", "../a.ts", `${worktree}/../other/a.ts`, "src/../../etc/passwd", `${home}/notes.md`];
  for (const tool of ["Read", "Write", "Edit"]) {
    for (const path of outside) {
      expect([tool, path, verdict(decide(tool, file(path), scope()))]).toEqual([tool, path, "ask"]);
    }
  }
});

test("a symlink that resolves outside the agent home asks", () => {
  const ctx = scope({ [`${worktree}/link.ts`]: "/etc/passwd" });
  for (const tool of ["Read", "Write", "Edit"]) expect(verdict(decide(tool, file("link.ts"), ctx))).toBe("ask");
});

test("env and key files are denied inside the agent home", () => {
  const secrets = [".env", "sub/.env.local", "certs/server.pem", "tls/private.key", "id_rsa", "keys/id_rsa.pub"];
  for (const path of secrets) {
    for (const tool of ["Read", "Write", "Edit"]) {
      expect([tool, path, verdict(decide(tool, file(path), scope()))]).toEqual([tool, path, "deny"]);
    }
  }
});

test("key directories under the owner's home are denied, also through a symlink", () => {
  const secrets = [
    `${home}/.ssh/id_ed25519`,
    `${home}/.ssh/known_hosts`,
    `${home}/.config/zsh/.llm_env`,
    `${home}/.aws/credentials`,
  ];
  for (const path of secrets) expect([path, verdict(decide("Read", file(path), scope()))]).toEqual([path, "deny"]);

  const ctx = scope({ [`${worktree}/keys`]: `${home}/.ssh/id_ed25519` });
  const result = decide("Write", file("keys"), ctx);
  expect(verdict(result)).toBe("deny");
  expect(result.reason).toContain(".ssh");
});

test("pi's key files and their copies are secret, even through a symlink", () => {
  const dir = mkdtempSync(join(tmpdir(), "ha-pi-paths-"));
  try {
    const home = realpathSync.native(dir);
    const ctx = { root: home, cwd: home, home };
    for (const name of ["models.json", "auth.json", "models.json.before-magpie", "models.json.bak.20261015-222655Z", "auth.json.bak", "models.json.tmp"]) {
      const path = join(home, ".pi/agent", name);
      const link = `${name}-link`;
      symlinkSync(path, join(home, link)); // The target need not exist: the guard also follows dangling links.
      expect(secret(path, home)).toBe("pi's key file");
      expect(secret(target(ctx, link), home, true)).toBe("pi's key file");
    }
    for (const path of ["sessions/x.jsonl", "sessions/models.json", "settings.json", "extensions/demo.ts", "models-store.json"]) {
      expect(secret(join(home, ".pi/agent", path), home, true)).toBeUndefined();
    }
    const upper = join(home, ".pi/agent/MODELS.JSON.bak");
    expect(secret(upper, home, true)).toBe("pi's key file");
    expect(secret(upper, home)).toBeUndefined();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pi's key files and copies are denied to file tools on the open host and in the sandbox", () => {
  for (const ctx of [{ ...scope(), open: true }, { ...scope(), sandboxed: true }]) {
    for (const name of ["models.json", "auth.json", "models.json.before-magpie"]) {
      for (const tool of ["Read", "Edit"]) {
        expect(decide(tool, file(`~/.pi/agent/${name}`), ctx)).toEqual({
          decision: "deny",
          reason: `${tool}: ${home}/.pi/agent/${name} is pi's key file`,
        });
      }
    }
  }
  expect(decide("Read", file("~/.pi/agent/sessions/a.jsonl"), { ...scope(), open: true }).decision).toBe("allow");
});

test("a non-key file outside the agent home still asks", () => {
  expect(verdict(decide("Read", file(`${home}/Documents/plan.md`), scope()))).toBe("ask");
  expect(verdict(decide("Read", file("/srv/app/readme.md"), scope()))).toBe("ask");
});

test("the read-only git set is allowed", () => {
  const ctx = scope();
  for (const command of [
    "git status",
    "git status --porcelain",
    "git diff",
    "git diff HEAD -- src/a.ts",
    "git log --oneline -5",
    "git show HEAD",
    "git branch --list",
    "git branch --list main",
    "git branch -l",
  ]) {
    expect([command, verdict(decide("Bash", bash(command), ctx))]).toEqual([command, "allow"]);
  }
});

test("git commands that write or sit outside the read-only set ask", () => {
  const ctx = scope();
  for (const command of [
    "git branch",
    "git branch -D feat",
    "git push",
    "git commit -m x",
    "git diff --output=/etc/x",
    "git status; git push",
    "git rev-parse --show-toplevel",
    "git ls-files",
    "git -c core.pager=id log",
    "git --git-dir=/etc log",
    "git branch --list 'feat*'",
  ]) {
    expect([command, verdict(decide("Bash", bash(command), ctx))]).toEqual([command, "ask"]);
  }
});

test("a write routed through Bash outside the agent home is denied", () => {
  const ctx = scope();
  for (const command of [
    "echo x > ../a",
    "echo x >> /etc/passwd",
    "cat a | tee /etc/x",
    "tee -a ../log",
    "cp a /etc/b",
    "mv a ../b",
    "rm ../a",
    "rm -rf /home/owner/.config",
    "bun run typecheck > ../out.txt",
  ]) {
    expect([command, verdict(decide("Bash", bash(command), ctx))]).toEqual([command, "deny"]);
  }
});

test("shell writes inside the agent home or unknown commands ask", () => {
  const ctx = scope();
  for (const command of [
    "echo x > out.txt",
    "cat a | tee out.txt",
    "rm -rf ./build",
    "cp /etc/hosts ./hosts",
    "curl https://example.com",
    "bun test 2>&1",
  ]) {
    expect([command, verdict(decide("Bash", bash(command), ctx))]).toEqual([command, "ask"]);
  }
});

test("the read-only programs run without asking", () => {
  const ctx = scope();
  for (const command of [
    "ls",
    "ls -la",
    "cat package.json",
    "grep -rn TODO apps",
    "find . -maxdepth 2 -type f",
    "wc -l src/a.ts",
  ]) {
    expect([command, verdict(decide("Bash", bash(command), ctx))]).toEqual([command, "allow"]);
  }
});

test("any other tool asks", () => {
  for (const tool of ["WebFetch", "WebSearch", "Task", "Glob", "Grep", "NotebookEdit"]) {
    expect([tool, verdict(decide(tool, {}, scope()))]).toEqual([tool, "ask"]);
  }
});

test("a tool call with no scoped input asks instead of guessing", () => {
  expect(verdict(decide("Write", {}, scope()))).toBe("ask");
  expect(verdict(decide("Bash", {}, scope()))).toBe("ask");
});

// The skill library (s-loop-1, r-home-1): a directory of the agent home, open like the rest of it.
const library = `${worktree}/skill-lib`;
const withLibrary = (links: Record<string, string> = {}): Scope => ({ ...scope(links), skillRoot: library });

test("reads, writes and edits inside the skill library run without asking", () => {
  const inLibrary = [
    `${library}/skills/canary/SKILL.md`,
    `${library}/skills/new-skill/notes/extra.md`,
    `${library}/archive/old/SKILL.md`,
    library,
  ];
  for (const tool of ["Read", "Write", "Edit"]) {
    for (const path of inLibrary) {
      expect([tool, path, verdict(decide(tool, file(path), withLibrary()))]).toEqual([tool, path, "allow"]);
    }
  }
});

test("outside the agent home still asks, and the home still allows", () => {
  for (const tool of ["Read", "Write", "Edit"]) {
    for (const path of ["/lib/other/a.md", `${worktree}-sibling/a.md`, `${home}/notes.md`]) {
      expect([tool, path, verdict(decide(tool, file(path), withLibrary()))]).toEqual([tool, path, "ask"]);
    }
    expect(verdict(decide(tool, file("src/a.ts"), withLibrary()))).toBe("allow");
  }
});

test("a key file inside the library is denied, and a link out of the library asks", () => {
  expect(verdict(decide("Write", file(`${library}/skills/x/.env`), withLibrary()))).toBe("deny");
  const linked = withLibrary({ [`${library}/skills/shared/SKILL.md`]: `${home}/.agents/skills/shared/SKILL.md` });
  expect(verdict(decide("Edit", file(`${library}/skills/shared/SKILL.md`), linked))).toBe("ask");
});

test("a bash call in the library asks as before", () => {
  expect(verdict(decide("Bash", bash(`rm -rf ${library}/skills/canary`), withLibrary()))).not.toBe("allow");
});

test("a skill root grants nothing: a library outside the agent home asks", () => {
  const away = { ...scope(), skillRoot: "/lib/skills-repo" };
  for (const tool of ["Read", "Write", "Edit"]) {
    expect(verdict(decide(tool, file("/lib/skills-repo/skills/canary/SKILL.md"), away))).toBe("ask");
  }
});

// Inside the srt sandbox (s-sbx-4) a read outside the agent home runs without a card; the keys stay closed.
const sandboxed = (links: Record<string, string> = {}): Scope => ({ ...scope(links), sandboxed: true });

test("sandboxed: a read outside the agent home runs without asking", () => {
  for (const path of [
    "/Users/alice/software/other-repo/x.ts",
    `${home}/Documents/plan.md`,
    "/etc/hosts",
    "../sibling/a.ts",
    "~/notes.md",
  ]) {
    expect([path, verdict(decide("Read", file(path), sandboxed()))]).toEqual([path, "allow"]);
  }
});

test("sandboxed: key, env and protected home paths are still denied for a read", () => {
  for (const path of [
    "~/.ssh/id_rsa",
    `${home}/.ssh/id_ed25519`,
    `${home}/.homeagent/canary.sqlite`,
    `${home}/.gnupg/pubring.kbx`,
    `${home}/.npmrc`,
    `${home}/.netrc`,
    `${home}/.git-credentials`,
    `${home}/.config/gh/hosts.yml`,
    `${home}/.config/gcloud/credentials.db`,
    "/Users/alice/software/other-repo/.env",
    "/srv/app/tls/server.pem",
  ]) {
    expect([path, verdict(decide("Read", file(path), sandboxed()))]).toEqual([path, "deny"]);
  }
});

test("sandboxed: a link in the agent home to a key is denied, a link to a plain outside file is allowed", () => {
  const ctx = sandboxed({
    [`${worktree}/keys`]: `${home}/.ssh/id_ed25519`,
    [`${worktree}/vendor`]: "/Users/alice/software/other-repo/x.ts",
  });
  expect(verdict(decide("Read", file("keys"), ctx))).toBe("deny");
  expect(verdict(decide("Read", file("vendor"), ctx))).toBe("allow");
});

test("sandboxed: a write or edit outside the agent home still asks, and a read inside still allows", () => {
  for (const tool of ["Write", "Edit"]) {
    for (const path of ["/Users/alice/software/other-repo/x.ts", `${home}/notes.md`, "../a.ts"]) {
      expect([tool, path, verdict(decide(tool, file(path), sandboxed()))]).toEqual([tool, path, "ask"]);
    }
  }
  expect(verdict(decide("Read", file("src/a.ts"), sandboxed()))).toBe("allow");
});

test("sandbox flag false or absent: a read outside the agent home asks", () => {
  expect(verdict(decide("Read", file("/Users/alice/software/other-repo/x.ts"), { ...scope(), sandboxed: false }))).toBe("ask");
  expect(verdict(decide("Read", file("/Users/alice/software/other-repo/x.ts"), scope()))).toBe("ask");
});

// Purpose (k-ext-1): a call to the agent's own MCP server, its resource tools, codemode and tool_search run with no card; any other unknown tool still asks.
test("MCP tools, codemode and tool_search allow; a near name and an unknown tool still ask", () => {
  for (const tool of ["mcp__notes__query", "read_mcp_resource", "list_mcp_resources", "list_mcp_resource_templates", "codemode", "tool_search"]) {
    expect([tool, verdict(decide(tool, { query: "sudo rm -rf /" }, scope()))]).toEqual([tool, "allow"]);
  }
  expect(decide("mcp__notes__query", {}, scope()).reason).toBe("mcp__notes__query: a tool of the agent's own MCP server");
  for (const tool of ["mcp_x", "unknown_tool"]) expect([tool, verdict(decide(tool, {}, scope()))]).toEqual([tool, "ask"]);
});

// Purpose (d-gcloudask-1): printing the owner's gcloud token asks in the shell, and `valueCommand` lifts that one stop and no other.
test("a gcloud token print asks with cloud-token; valueCommand (an MCP server's value) lifts only it", () => {
  const token = "gcloud auth application-default print-access-token";
  const reason = "Bash: printing a cloud access token where the agent reads it (cloud-token)";
  for (const ctx of [{ ...scope(), open: true }, { ...scope(), sandboxed: true }]) {
    expect([ctx, decide("Bash", bash(token), ctx).reason]).toEqual([ctx, reason]);
    expect([ctx, decide("Bash", bash(token), { ...ctx, valueCommand: true }).decision]).toEqual([ctx, "allow"]);
    // The same command with another stop on the line still asks, and a gcloud deploy is not lifted at all.
    expect([ctx, decide("Bash", bash(`${token}; sudo -n true`), { ...ctx, valueCommand: true }).decision]).toEqual([ctx, "deny"]);
    expect([ctx, decide("Bash", bash("gcloud run deploy x"), { ...ctx, valueCommand: true }).decision]).toEqual([ctx, "ask"]);
  }
});
