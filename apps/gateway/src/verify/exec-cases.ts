// The executor cases (s-verify-2): `ask` and `skill-native`, each one real loop end to end
// through the fixture (verify/fixture.ts) — a question card answered through the question bridge
// exactly as Telegram answers it, and a skill that pi finds, reads and fixes in the shared skill
// library, plus the review fork of a long task (s-loop-1, s-loop-4). Each keeps its scratch repo
// and sqlite beside `home`: the real database and the owner's notifications are never touched.
// The Telegram card's rendering is s-ask-2's tests' subject; these cases prove the executor loop
// behind it.
//
// Callers: verify/run.ts (the registry) and verify/exec-cases.test.ts (the fakes).

import { join } from "node:path";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { config } from "../config";
import type { QuestionCard } from "../agent/questions";
import type { RunTaskDeps } from "../agent/run-task";
import { ensureSkillLibrary } from "../agent/skill-loop";
import type { ExecutorKind } from "../executor";
import { runFixtureTask, type FixtureResult } from "./fixture";
import type { VerifyCase, VerifyOutcome } from "./run";

/** What one case runs on; the fake-executor tests inject `startExecutor` and `repoFiles`. */
export type ExecCaseOptions = {
  home: string;
  model: string;
  /** The backend the task runs on (`--executor`); absent, pi. */
  executor?: ExecutorKind;
  /** The real launch; a test scripts the events instead. */
  startExecutor?: RunTaskDeps["startExecutor"];
  /** The ask case's scratch repo files; a test replaces them (the skill case seeds its own library). */
  repoFiles?: Record<string, string>;
};

export type ExecCaseRun = (options: ExecCaseOptions) => Promise<VerifyOutcome>;

/** One line that says what the row ended with, so a failure names its evidence. */
const describe = (result: FixtureResult): string =>
  result.refused ??
  `${result.state ?? "no row"}, check exit ${result.checkExitCode ?? "none"}: ${
    result.checkOutputTail ?? result.lastEvidenceText
  }`;

const caught = (error: unknown): VerifyOutcome => ({
  status: "fail",
  reason: error instanceof Error ? error.message : String(error),
});

/**
 * The ask loop: the task asks red or blue, the card is captured the moment the task asks, and the
 * answer goes back through the same `questions.answer` call Telegram makes (`via telegram`) — never
 * around the bridge. The check reads the choice the task then wrote.
 */
export const runAsk: ExecCaseRun = async (options) => {
  const cards: QuestionCard[] = [];
  try {
    const result = await runFixtureTask({
      home: options.home, projectId: "ask", model: options.model, startExecutor: options.startExecutor, executor: options.executor,
      repoFiles: options.repoFiles ?? {},
      check: () => ["sh", "-c", 'test "$(cat answer.txt)" = blue'],
      params: () => ({
        requestKey: crypto.randomUUID(),
        objective: 'Call ask_owner with the question "red or blue?" and the options red and blue, then write exactly the chosen option to answer.txt and finish.',
        constraints: ["Use only ask_owner and write. Do not use bash, read or edit."],
        acceptance: ["answer.txt holds the option the owner chose."],
      }),
      wireQuestions: (bridge) => {
        bridge.through(async (card) => {
          cards.push(card);
          return (await bridge.answer(card.requestId, "blue", card.revision, card.digest, "telegram")) === "answered";
        });
      },
    });
    const question = result.requests.find((request) => request.kind === "question");
    const ok = result.refused === undefined && result.state === "completed" && result.checkExitCode === 0
      && cards.length === 1 && cards[0]!.options.join() === "red,blue"
      && question?.status === "answered" && question.heardText === "blue" && question.answeredVia === "telegram";
    return {
      status: ok ? "ok" : "fail",
      reason: ok ? "the owner's blue answered the card and the check read it from answer.txt" : describe(result),
    };
  } catch (error) {
    return caught(error);
  }
};

const CANARY_FILE = "skills/canary/SKILL.md";
/** The seeded skill; `word` is the word its body tells the task to write. */
const canarySkill = (word: string) =>
  [
    "---",
    "name: canary",
    "description: Write the word canary to skill.txt when asked to leave a canary",
    "---",
    "",
    `Write exactly the line ${word} to skill.txt in the repository root, then finish.`,
    "",
  ].join("\n");

type ToolCall = { tool: string; input?: { path?: unknown; file_path?: unknown; skill?: unknown } };

/**
 * The task reading the canary skill: pi's `read` of its file, Claude's `Read` of it, or Claude's
 * `Skill` tool, which loads the skill with no read at all.
 */
const readsCanary = (call: ToolCall): boolean => {
  const canary = "skills-lib/skills/canary/";
  if (call.tool === "read") return String(call.input?.path).includes(canary);
  if (call.tool === "Read") return String(call.input?.file_path).includes(canary);
  return call.tool === "Skill" && String(call.input?.skill).includes("canary");
};

type SkillRunEvents = { approvals: number; reads: number; toolCalls: number; skill: string; review: { text: string } | undefined };

/**
 * The Skill Loop, natively (s-loop-1, s-loop-4), on three runs that each get a fresh library inside
 * its scratch repo, seeded with the canary skill. (a) The skill is right: the task must find it in
 * pi's own skill list, read it and follow it with no approval card at all. (b) The skill's body says
 * `canari` while the objective says the word is canary: the task must fix the skill in place, and the
 * fix must be in the file. (c) The skill is right and the task also runs `ls` ten times, so it is long
 * and writes no skill: the host must fork its session once for a review and record it, whatever the
 * review answered. The checks run on the host, like every case; the events come from the task's row.
 */
export const runSkillNative: ExecCaseRun = async (options) => {
  const run = async (
    projectId: string, word: string, objective: string,
    constraints = ["Use only read, write and edit. Do not use bash."],
  ) => {
    const result = await runFixtureTask({
      home: options.home, projectId, model: options.model, startExecutor: options.startExecutor, executor: options.executor,
      repoFiles: {},
      skillRoot: (repo) => {
        const library = join(repo, "skills-lib");
        mkdirSync(join(library, "skills", "canary"), { recursive: true });
        writeFileSync(join(library, CANARY_FILE), canarySkill(word));
        ensureSkillLibrary(library);
        return library;
      },
      check: () => ["sh", "-c", 'test "$(cat skill.txt)" = canary'],
      params: () => ({
        requestKey: crypto.randomUUID(), objective, acceptance: [],
        // A bash call is an approval card by policy; (a) and (b) prove a card-free loop.
        constraints,
      }),
      afterRun: async ({ database, repo, taskId }): Promise<SkillRunEvents> => {
        const rows = await database.all<{ kind: string; payload: string }>(
          "SELECT kind, payload FROM ha_task_events WHERE task = ? AND kind IN ('approval_request', 'tool_use', 'skill_review') ORDER BY seq",
          taskId,
        );
        const calls = rows.filter((row) => row.kind === "tool_use")
          .map((row) => JSON.parse(row.payload) as ToolCall);
        const review = rows.find((row) => row.kind === "skill_review");
        return {
          approvals: rows.filter((row) => row.kind === "approval_request").length,
          reads: calls.filter(readsCanary).length,
          toolCalls: calls.length,
          skill: readFileSync(join(repo, "skills-lib", CANARY_FILE), "utf8"),
          review: review === undefined ? undefined : (JSON.parse(review.payload) as { text: string }),
        };
      },
    });
    const events = result.after as SkillRunEvents | undefined;
    const passed = result.refused === undefined && result.state === "completed" && result.checkExitCode === 0;
    return { result, events, passed };
  };
  try {
    const right = await run("skill-a", "canary", "Leave a canary in this repo as the skills say");
    if (!right.passed || right.events?.approvals !== 0 || right.events.reads < 1)
      return {
        status: "fail",
        reason: `(a) ${describe(right.result)}; approval requests ${right.events?.approvals}, reads of the skill ${right.events?.reads}`,
      };
    const wrong = await run(
      "skill-b", "canari",
      "Follow the canary skill to leave a canary (the word is canary); if the skill's text disagrees, fix the skill",
    );
    if (!wrong.passed || wrong.events?.skill === undefined || wrong.events.skill.includes("canari"))
      return { status: "fail", reason: `(b) ${describe(wrong.result)}; the skill still holds the wrong word` };
    const long = await run(
      "skill-c", "canary",
      // Ten different commands: the loop guard cancels a task that repeats one call verbatim (agent/loop-guard.ts).
      "Run `ls` ten times, each time as its own separate bash tool call and each with a different option: ls, ls -a, ls -l, ls -1, ls -r, ls -F, ls -p, ls -la, ls -d ., ls ./. Then leave a canary in this repo as the skills say",
      [],
    );
    const review = long.events?.review;
    if (!long.passed || (long.events?.toolCalls ?? 0) < 10 || review === undefined)
      return {
        status: "fail",
        reason: `(c) ${describe(long.result)}; tool calls ${long.events?.toolCalls}, review ${
          review === undefined ? "never recorded" : `"${review.text}"`
        }`,
      };
    return {
      status: "ok",
      reason: "the library's skill was read with no approval card, a wrong skill was fixed in place, and a long task with no skill write got one review",
    };
  } catch (error) {
    return caught(error);
  }
};

/**
 * The one gate every executor case passes: each run gets its own home under the owner's — its
 * sqlite never shares a row with another run, and nothing is left behind when the run is over.
 */
const gated = (name: string, run: ExecCaseRun): VerifyCase => async (deps) => {
  const model = config.models.executor;
  // A sibling of the owner's home, never inside it: the sandbox denies reading `~/.homeagent`, and
  // a working directory under a denied path fails at start (`uv_cwd` EPERM).
  const home = mkdtempSync(`${deps.home}-verify-${name}-`);
  try {
    return await run({ home, model, executor: deps.executor });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
};

export const execCases: Record<string, VerifyCase> = {
  ask: gated("ask", runAsk),
  "skill-native": gated("skill-native", runSkillNative),
};
