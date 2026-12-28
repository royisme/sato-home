// The executor cases on fakes (s-verify-2), scripted like ops/canary.test.ts scripts its executor:
// each case passes on its own script and fails on one wrong script — the ask case on no question
// event, the skill-native case on a skill never read, on a wrong skill never fixed in the file and on
// a long task never reviewed. The real checks still run on the host: the ask and skill checks really read
// the files the scripted executor wrote, and the skill case's fake records the library's text while its
// repo still exists (d-verifylib-1: the library lives inside the repo and goes with it).

import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inside } from "../claude/scope";
import type { RunTaskDeps } from "../agent/run-task";
import { buildSandboxSettings } from "../executor/sandbox";
import type { PiStartParams } from "../executor/pi-session";
import type { TaskEvent, TaskHandle } from "../executor/types";
import { grantOf } from "../executor/write-grant";
import { execCases, runAsk, runSkillNative } from "./exec-cases";

const home = () => mkdtempSync(join(tmpdir(), "exec-case-"));
const model = "magpie/test-model";
const result = { type: "result" as const, ok: true, text: "done", costUsd: 0 };

/** The ask case's executor: it asks red or blue, and writes whatever the owner's tap answered. */
const askExecutor = (asks: boolean): RunTaskDeps["startExecutor"] => {
  const queue: TaskEvent[] = [];
  let wake: (() => void) | undefined;
  let cwd = "";
  const push = (event: TaskEvent) => {
    queue.push(event);
    wake?.();
    wake = undefined;
  };
  const handle: TaskHandle = {
    sessionId: undefined,
    events: {
      async *[Symbol.asyncIterator]() {
        while (true) {
          const next = queue.shift();
          if (next !== undefined) {
            yield next;
            continue;
          }
          await new Promise<void>((resolve) => { wake = resolve; });
        }
      },
    },
    steer: async () => {}, cancel: async () => {}, answer: () => {},
    choose: (requestId, value) => {
      void requestId;
      if (value === undefined) return false;
      push({ type: "tool_result", toolUseId: "ask-1", text: `The owner chose: ${value}` });
      writeFileSync(join(cwd, "answer.txt"), `${value}\n`);
      push(result);
      return true;
    },
  };
  return (_kind, params) => {
    cwd = params.cwd;
    push({ type: "init", sessionId: crypto.randomUUID() });
    if (asks) {
      push({ type: "question", requestId: "ask-red-blue", question: "red or blue?", options: ["red", "blue"] });
    } else {
      // The wrong script: it never asks, guesses red, and the check refuses it.
      writeFileSync(join(cwd, "answer.txt"), "red\n");
      push(result);
    }
    return handle;
  };
};

test("the ask case passes on an asked-and-answered card and fails on no question event", async () => {
  const passing = home();
  try {
    const outcome = await runAsk({ home: passing, model, startExecutor: askExecutor(true) });
    expect(outcome.status).toBe("ok");
    expect(outcome.reason).toContain("blue");
  } finally {
    rmSync(passing, { recursive: true, force: true });
  }
  const failing = home();
  try {
    const outcome = await runAsk({ home: failing, model, startExecutor: askExecutor(false) });
    expect(outcome.status).toBe("fail");
    expect(outcome.reason).toContain("check exit 1");
  } finally {
    rmSync(failing, { recursive: true, force: true });
  }
}, 30_000);

/**
 * The skill-native case's executor, standing in for pi: it reads the canary skill in the library the
 * task was started with (`params.skillRoot`), follows it by writing the word the objective names, and
 * — only when `fixes` — repairs the skill's misspelling with an `edit`, as the objective allows. The
 * ten-`ls` task of case (c) makes ten bash calls unless `long` is false. The review fork of that task
 * (`params.forkSessionId`) answers "Nothing to save", or — when `reviewEdits` — appends a line to the
 * canary with an `edit`.
 */
/** What the fake records for one start: the library's place, the grant its edit asks, and the fork's text. */
type SkillStart = {
  skillRoot?: string;
  fork?: string;
  /** The library's real path lies inside the task root's real path (the defect this item fixes). */
  inside: boolean;
  /** What the executor's own gate (`grantOf`, `executor/write-grant.ts`) asks for the canary edit. */
  grant: ReturnType<typeof grantOf>;
  /** The canary's text when a review fork ends, read while the repo still exists. */
  text?: string;
};

const skillExecutor = (
  // `claude` names the tool a Claude run uses to use the skill: its `Read`, or the `Skill` tool alone.
  script: { reads: boolean; fixes: boolean; long?: boolean; reviewEdits?: boolean; claude?: "Read" | "Skill" },
  starts: SkillStart[] = [],
  kinds: string[] = [],
): RunTaskDeps["startExecutor"] =>
  (kind, params) => {
    kinds.push(kind);
    const fork = (params as PiStartParams).forkSessionId;
    const file = join(params.skillRoot!, "skills", "canary", "SKILL.md");
    const start: SkillStart = {
      skillRoot: params.skillRoot,
      inside: inside(realpathSync(params.skillRoot!), realpathSync(params.root)),
      grant: grantOf(file, params, buildSandboxSettings(params, { allowedDomains: [] }), "Edit"),
      ...(fork === undefined ? {} : { fork }),
    };
    starts.push(start);
    return {
      sessionId: undefined,
      events: (async function* (): AsyncGenerator<TaskEvent> {
        yield { type: "init", sessionId: crypto.randomUUID() };
        if (fork !== undefined) {
          if (script.reviewEdits) {
            writeFileSync(file, `${readFileSync(file, "utf8")}Check the word twice.\n`);
            yield { type: "tool_use", id: "e2", tool: "edit", input: { path: file, edits: [] } };
          }
          // Recorded before the result yield: the consumer stops pulling at the result, so code
          // after the last yield never runs (d-verifylib-1).
          start.text = readFileSync(file, "utf8");
          yield { ...result, text: script.reviewEdits ? "Saved one line." : "Nothing to save" };
          return;
        }
        if (script.reads) {
          if (script.claude === "Read") yield { type: "tool_use", id: "r1", tool: "Read", input: { file_path: file } };
          else if (script.claude === "Skill") yield { type: "tool_use", id: "r1", tool: "Skill", input: { skill: "homeagent:canary" } };
          else yield { type: "tool_use", id: "r1", tool: "read", input: { path: file } };
        }
        if (script.long !== false && params.objective.includes("ten times"))
          for (let call = 0; call < 10; call += 1) yield { type: "tool_use", id: `b${call}`, tool: "bash", input: { command: `ls -${call}` } };
        writeFileSync(join(params.cwd, "skill.txt"), "canary\n");
        const text = readFileSync(file, "utf8");
        if (script.fixes && text.includes("line canari to")) {
          writeFileSync(file, text.replace("line canari to", "line canary to"));
          yield { type: "tool_use", id: "e1", tool: "edit", input: { path: file, edits: [] } };
        }
        yield result;
      })(),
      steer: async () => {}, cancel: async () => {}, answer: () => {},
    };
  };

test("The skill library is inside the task's root, so editing the skill is no write grant, as in the product (d-verifylib-1).", async () => {
  const starts: SkillStart[] = [];
  const passing = home();
  try {
    const outcome = await runSkillNative({ home: passing, model, startExecutor: skillExecutor({ reads: true, fixes: true }, starts) });
    expect(outcome).toEqual({ status: "ok", reason: expect.stringContaining("got one review") });
    // Four starts — three tasks and the review fork — each with the library inside its own repo, so
    // the canary edit needs no grant, and the review saved nothing (the fork's last read holds the word).
    expect(starts).toHaveLength(4);
    for (const start of starts) {
      expect(start.inside).toBe(true);
      expect(start.grant).toBeUndefined();
      expect(start.skillRoot!.endsWith(join("repo", "skills-lib"))).toBe(true);
    }
    expect(starts[3]!.fork).toEqual(expect.any(String));
    expect(starts[3]!.text).toContain("Write exactly the line canary to");
    expect(starts[3]!.text).not.toContain("canari");
  } finally {
    rmSync(passing, { recursive: true, force: true });
  }
}, 60_000);

test("the skill-native case counts a Claude run's Read or Skill call and starts the Claude backend with --executor", async () => {
  for (const claude of ["Read", "Skill"] as const) {
    const claudeHome = home();
    const kinds: string[] = [];
    try {
      const outcome = await runSkillNative({
        home: claudeHome, model, executor: "claude", startExecutor: skillExecutor({ reads: true, fixes: true, claude }, [], kinds),
      });
      expect(outcome).toEqual({ status: "ok", reason: expect.stringContaining("got one review") });
      // The row stores the backend, so all three tasks and the review fork start as claude.
      expect(kinds).toEqual(["claude", "claude", "claude", "claude"]);
    } finally {
      rmSync(claudeHome, { recursive: true, force: true });
    }
  }
}, 60_000);

test("the skill-native case also passes when the review edits the skill in place", async () => {
  const starts: SkillStart[] = [];
  const saved = home();
  try {
    const outcome = await runSkillNative({ home: saved, model, startExecutor: skillExecutor({ reads: true, fixes: true, reviewEdits: true }, starts) });
    expect(outcome.status).toBe("ok");
    // The review round's edit is in the text the fork read at its end; the host committed nothing.
    const fork = starts.find((start) => start.fork !== undefined);
    expect(fork?.text).toContain("Check the word twice.");
  } finally {
    rmSync(saved, { recursive: true, force: true });
  }
}, 60_000);

test("the skill-native case fails when the long task is too short to be reviewed", async () => {
  const short = home();
  try {
    const outcome = await runSkillNative({ home: short, model, startExecutor: skillExecutor({ reads: true, fixes: true, long: false }) });
    expect(outcome.status).toBe("fail");
    expect(outcome.reason).toContain("(c)");
    expect(outcome.reason).toContain("tool calls 1");
    expect(outcome.reason).toContain("review never recorded");
  } finally {
    rmSync(short, { recursive: true, force: true });
  }
}, 60_000);

test("the skill-native case fails on a skill nobody read, and on a wrong skill nobody fixed", async () => {
  const blind = home();
  try {
    const outcome = await runSkillNative({ home: blind, model, startExecutor: skillExecutor({ reads: false, fixes: true }) });
    expect(outcome.status).toBe("fail");
    expect(outcome.reason).toContain("(a)");
    expect(outcome.reason).toContain("reads of the skill 0");
  } finally {
    rmSync(blind, { recursive: true, force: true });
  }
  const unfixed = home();
  try {
    const outcome = await runSkillNative({ home: unfixed, model, startExecutor: skillExecutor({ reads: true, fixes: false }) });
    expect(outcome.status).toBe("fail");
    expect(outcome.reason).toContain("(b)");
    expect(outcome.reason).toContain("the skill still holds the wrong word");
  } finally {
    rmSync(unfixed, { recursive: true, force: true });
  }
}, 60_000);

test("the registry has skill-native and no longer has the controller-side skill case", () => {
  expect(Object.keys(execCases)).toEqual(["ask", "skill-native"]);
});
