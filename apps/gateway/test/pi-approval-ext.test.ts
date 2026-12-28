// The gate inside the child (executor/pi-approval-ext.ts): a path that can never be granted is
// refused there, before anybody is asked, and the model is told the host refused it — never that
// the owner denied it. The real extension, a fake scope and a fake dialog. Caller: `bun test`.

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import approvalExtension from "../src/executor/pi-approval-ext";


type ToolCallEvent = { toolName: string; input: Record<string, unknown> };
type Ctx = {
  ui: {
    confirm(title: string, message: string): Promise<boolean>;
    notify?(message: string, type?: "info" | "warning" | "error"): void;
  };
};
type Handler = (
  event: ToolCallEvent,
  ctx: Ctx,
) => Promise<{ block: true; reason?: string } | undefined>;

/** The handler the extension registers: the real one, loaded from the source file. */
const handlerOf = (): Handler => {
  let handler: Handler | undefined;
  approvalExtension({ on: (_event, registered) => { handler = registered as Handler; } });
  if (handler === undefined) throw new Error("the extension registered no handler");
  return handler;
};

/** The owner's home for one test: the protected paths are under it. */
const homeOf = () => {
  const home = mkdtempSync(join(tmpdir(), "ha-ext-"));
  mkdirSync(join(home, ".homeagent"));
  const before = process.env.HOMEAGENT_HOME;
  process.env.HOMEAGENT_HOME = home;
  return {
    home,
    restore: () => {
      if (before === undefined) delete process.env.HOMEAGENT_HOME;
      else process.env.HOMEAGENT_HOME = before;
    },
  };
};

test("a path that can never be granted is refused without asking the owner", async () => {
  const { home, restore } = homeOf();
  try {
    const asked: string[] = [];
    const notified: string[] = [];
    const blocked = await handlerOf()(
      { toolName: "write", input: { path: join(home, ".homeagent/config.json"), content: "x" } },
      {
        ui: {
          confirm: async (title) => { asked.push(title); return true; },
          notify: (message) => { notified.push(message); },
        },
      },
    );
    expect(blocked).toMatchObject({ block: true });
    // The model is told the host refused the path, not that the owner denied it.
    expect(blocked?.reason).toContain("can never be granted");
    expect(blocked?.reason).not.toContain("owner");
    // The owner was never asked, and the client is told so the owner hears the refusal line.
    // (The gate's own verdict notice travels the same channel first; s-aud-1.)
    expect(asked).toEqual([]);
    const refused = notified.map((message) => JSON.parse(message) as Record<string, unknown>).filter((m) => m.homeagent === "refused");
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({
      homeagent: "refused",
      // The path as the filesystem sees it: `/var` and `/private/var` are one path on macOS.
      path: join(realpathSync(home), ".homeagent", "config.json"),
      reason: "a protected file",
    });
    // The gate's verdict on the same call was reported too: the policy asked, before the refusal.
    const verdicts = notified.map((message) => JSON.parse(message) as Record<string, unknown>).filter((m) => m.homeagent === "verdict");
    expect(verdicts).toEqual([
      {
        homeagent: "verdict",
        layer: "rule",
        tool: "Write",
        input: { file_path: join(home, ".homeagent/config.json") },
        verdict: "ask",
        reason: expect.stringContaining("outside the agent home"),
      },
    ]);
  } finally { restore(); }
});

test("an env file is refused the same way, whatever its case", async () => {
  const { home, restore } = homeOf();
  try {
    const blocked = await handlerOf()(
      { toolName: "write", input: { path: join(home, "notes", ".ENV"), content: "x" } },
      { ui: { confirm: async () => true } },
    );
    expect(blocked?.reason).toContain("can never be granted");
  } finally { restore(); }
});

test("a write outside the agent home asks the owner, and the owner's yes lets it run", async () => {
  const { home, restore } = homeOf();
  try {
    const asked: string[] = [];
    const allowed = await handlerOf()(
      { toolName: "write", input: { path: join(home, "notes.txt"), content: "x" } },
      { ui: { confirm: async (title) => { asked.push(title); return true; } } },
    );
    expect(asked).toHaveLength(1);
    expect(allowed).toBeUndefined();
  } finally { restore(); }
});

test("every verdict is reported as a notify, allow rows included (s-aud-1)", async () => {
  const notified: string[] = [];
  const ctx = { ui: { confirm: async () => true, notify: (message: string) => { notified.push(message); } } };
  // A read inside the agent home (the tests run in the repo) runs with no dialog: its allow verdict
  // is what ha_verdicts never had a row for before this slice.
  const ran = await handlerOf()({ toolName: "read", input: { path: "package.json" } }, ctx);
  expect(ran).toBeUndefined();
  // A bash call the allowlist answers: the policy's own input shape (a command, not a file's body).
  await handlerOf()({ toolName: "bash", input: { command: "ls" } }, ctx);
  expect(notified.map((message) => JSON.parse(message))).toEqual([
    {
      homeagent: "verdict",
      layer: "rule",
      tool: "Read",
      input: { file_path: "package.json" },
      verdict: "allow",
      reason: "Read: inside the agent home",
    },
    {
      homeagent: "verdict",
      layer: "rule",
      tool: "Bash",
      input: { command: "ls" },
      verdict: "allow",
      reason: "Bash: read-only commands in the task's scope",
    },
  ]);
  // The gate's own question tool is exempt, as it is from the gate itself.
  notified.length = 0;
  await handlerOf()({ toolName: "ask_owner", input: { question: "ship?" } }, ctx);
  expect(notified).toEqual([]);
  // report_progress only reports (s-prog-6): not gated, no verdict, no dialog.
  const gated = await handlerOf()({ toolName: "report_progress", input: { stage: "downloading", done: 1, total: 2 } }, ctx);
  expect(gated).toBeUndefined();
  expect(notified).toEqual([]);
});

/** Runs `body` with HOMEAGENT_SKILL_ROOT set (or unset when `root` is undefined), then puts it back. */
const withSkillRoot = async (root: string | undefined, body: () => Promise<void>) => {
  const before = process.env.HOMEAGENT_SKILL_ROOT;
  if (root === undefined) delete process.env.HOMEAGENT_SKILL_ROOT;
  else process.env.HOMEAGENT_SKILL_ROOT = root;
  try {
    await body();
  } finally {
    if (before === undefined) delete process.env.HOMEAGENT_SKILL_ROOT;
    else process.env.HOMEAGENT_SKILL_ROOT = before;
  }
};

test("with the skill library in the agent home, reading and writing a skill asks nobody", async () => {
  const { home, restore } = homeOf();
  const before = process.env.HOMEAGENT_SCOPE_ROOT;
  try {
    const agent = join(home, "agent");
    const library = join(agent, "skill-lib");
    mkdirSync(join(library, "skills", "canary"), { recursive: true });
    process.env.HOMEAGENT_SCOPE_ROOT = agent;
    const asked: string[] = [];
    const ctx = { ui: { confirm: async (title: string) => { asked.push(title); return true; } } };
    await withSkillRoot(library, async () => {
      const skill = join(library, "skills", "canary", "SKILL.md");
      for (const toolName of ["read", "write", "edit"])
        expect(await handlerOf()({ toolName, input: { path: skill } }, ctx)).toBeUndefined();
      expect(asked).toEqual([]);
    });
  } finally {
    if (before === undefined) delete process.env.HOMEAGENT_SCOPE_ROOT;
    else process.env.HOMEAGENT_SCOPE_ROOT = before;
    restore();
  }
});

test("without the agent home in the env, a write to a skill library outside the task's directory still asks the owner", async () => {
  const { home, restore } = homeOf();
  try {
    const asked: string[] = [];
    await withSkillRoot(undefined, async () => {
      const allowed = await handlerOf()(
        { toolName: "write", input: { path: join(home, "skills-lib", "skills", "canary", "SKILL.md") } },
        { ui: { confirm: async (title) => { asked.push(title); return true; } } },
      );
      expect(allowed).toBeUndefined();
    });
    expect(asked).toHaveLength(1);
  } finally { restore(); }
});

// Purpose: the real pi hook blocks malformed and retired notes privately, and allows a well-formed note.
test("tool-note shape and retired-file refusals run after allow without refusal notices", async () => {
  const { home, restore } = homeOf();
  const before = process.env.HOMEAGENT_SCOPE_ROOT;
  try {
    const library = join(home, "skill-lib");
    mkdirSync(join(library, "tool-notes"), { recursive: true });
    const path = join(library, "tool-notes/a.md");
    process.env.HOMEAGENT_SCOPE_ROOT = home;
    await withSkillRoot(library, async () => {
      const notices: string[] = [];
      const ctx = { ui: {
        confirm: async () => { throw new Error("no owner card expected"); },
        notify: (message: string) => { notices.push(message); },
      } };
      expect(await handlerOf()({ toolName: "write", input: { path, content: "not a heading" } }, ctx))
        .toEqual({ block: true, reason: "A tool note's first line is a Markdown heading of at most 150 characters: it is the note's line in every task's brief. Nothing was written." });
      expect(await handlerOf()({ toolName: "write", input: { path: join(library, "TOOLS.md"), content: "old" } }, ctx))
        .toEqual({ block: true, reason: `\`TOOLS.md\` is no longer read: every task's brief lists the tool notes in \`${realpathSync(library)}/tool-notes/\`, one note per file. Nothing was written.` });
      expect(notices.map((notice) => JSON.parse(notice)).filter((notice) => notice.homeagent === "refused")).toEqual([]);
      expect(await handlerOf()({ toolName: "write", input: { path, content: "# Valid\nbody" } }, ctx)).toBeUndefined();
    });
  } finally {
    if (before === undefined) delete process.env.HOMEAGENT_SCOPE_ROOT;
    else process.env.HOMEAGENT_SCOPE_ROOT = before;
    restore();
    rmSync(home, { recursive: true, force: true });
  }
});

/** Runs `body` with HOMEAGENT_SANDBOXED set to `value` (unset when undefined), then puts it back. */
const withSandboxFlag = async (value: string | undefined, body: () => Promise<void>) => {
  const before = process.env.HOMEAGENT_SANDBOXED;
  if (value === undefined) delete process.env.HOMEAGENT_SANDBOXED;
  else process.env.HOMEAGENT_SANDBOXED = value;
  try {
    await body();
  } finally {
    if (before === undefined) delete process.env.HOMEAGENT_SANDBOXED;
    else process.env.HOMEAGENT_SANDBOXED = before;
  }
};

/** What the extension does with one Bash command: the dialogs it raised and whether it blocked. */
const bashCall = async (command: string) => {
  const asked: string[] = [];
  const result = await handlerOf()(
    { toolName: "bash", input: { command } },
    { ui: { confirm: async (title) => { asked.push(title); return true; } } },
  );
  return { asked, blocked: result !== undefined };
};

test("with the sandbox flag, ordinary Bash work runs with no card and hard stops still ask or block (s-sbx-3)", async () => {
  await withSandboxFlag("1", async () => {
    for (const command of ["mkdir -p out", "sed -i 's/a/b/' f.ts", "bun test x.test.ts", "git commit -m work"]) {
      expect(await bashCall(command)).toEqual({ asked: [], blocked: false });
    }
    expect((await bashCall("git push")).asked).toHaveLength(1);
    expect(await bashCall("sudo true")).toEqual({ asked: [], blocked: true });
    expect(await bashCall("rm -rf ..")).toEqual({ asked: [], blocked: true });
  });
});

test("without the sandbox flag, or with any value but 1, the read-only allowlist stays the rule (s-sbx-3)", async () => {
  for (const flag of [undefined, "", "0", "true"]) {
    await withSandboxFlag(flag, async () => {
      expect((await bashCall("mkdir -p out")).asked).toHaveLength(1);
      expect(await bashCall("ls")).toEqual({ asked: [], blocked: false });
    });
  }
});

test("run_feature passes through without an approval card, like the web tools (k-secret-2)", async () => {
  const asked: string[] = [];
  const notified: string[] = [];
  const result = await handlerOf()(
    { toolName: "run_feature", input: { name: "omnivoice", args: ["--status"] } },
    {
      ui: {
        confirm: async (title) => { asked.push(title); return true; },
        notify: (message) => { notified.push(message); },
      },
    },
  );
  expect(result).toBeUndefined();
  expect(asked).toEqual([]);
  expect(notified).toEqual([]);
});
