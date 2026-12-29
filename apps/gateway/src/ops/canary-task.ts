// The daily canary, a short caller of the executor fixture (s-verify-2): the fixture holds the
// scratch repo, the sqlite, the bridges, the controller, the harness and the launch; this file
// only names the canary's repo, model, objective and check. Callers: ops/canary.ts (the report),
// the verifier's canary case (verify/live.ts) and ops/canary.test.ts.

import type { RunTaskDeps } from "../agent/run-task";
import { persisted } from "../config";
import { liveConfig } from "../config/store";
import { runFixtureTask } from "../verify/fixture";

export type CanaryOutcome = { ok: boolean; reason: string };

const CANARY_TEST = [
  'import { expect, test } from "bun:test";',
  'import { readFileSync } from "node:fs";',
  'test("the executor wrote the canary", () => {',
  '  expect(readFileSync(new URL("answer.txt", import.meta.url), "utf8")).toBe("canary\\n");',
  '});',
  '',
].join("\n");

/** The real launch, durable driver, sandboxed executor and host check; only tests replace the executor. */
export async function canaryTask(
  home: string,
  startExecutor?: RunTaskDeps["startExecutor"],
): Promise<CanaryOutcome> {
  const settings = (liveConfig.current ?? persisted).task;
  const result = await runFixtureTask({
    home,
    projectId: "canary",
    // `task.canaryModel` when the owner set one (D3), else the task layer's default model.
    model: settings.canaryModel ?? settings.defaultModel,
    // Only write: a model that chooses to run the test itself (host_exec) raised a card and failed the
    // canary (2026-11-10, MiniMax-M3); the host runs the check.
    tools: "write",
    startExecutor,
    repoFiles: { "canary.test.ts": CANARY_TEST },
    check: () => ["bun", "test"],
    params: () => ({
      requestKey: crypto.randomUUID(),
      objective: 'Call write now with {"path":"answer.txt","content":"canary\\n"}, then finish. No inspection is needed: the repository contains canary.test.ts, which checks that exact file content.',
      constraints: ["Use only write. Do not use bash, read or edit. Do not change canary.test.ts, commit or install anything. The host runs the check."],
      acceptance: ["bun test passes with the original canary.test.ts"],
    }),
  });
  const ok = result.state === "completed" && result.acceptanceState === "verified" && result.checkExitCode === 0;
  return {
    ok,
    reason: ok ? "sandbox executor and bun test passed" : result.refused ?? result.checkOutputTail ?? result.lastEvidenceText,
  };
}
