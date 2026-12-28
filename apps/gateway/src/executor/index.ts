// The selector of x-a: the one place a task's backend is chosen by name. The kind is stored on the
// row when the task is created, so a resume runs the backend it started with, not today's config.
// `pi` (x-b) and `claude` are built; `codex` (x-c) is named here and throws until it is.

import { startTask } from "../claude/executor";
import { persisted } from "../config";
import { withLocalBin } from "./local-bin";
import { startPi } from "./pi";
import { createReviewer } from "./reviewer";
import type { StartTaskParams, TaskHandle } from "./types";

export type { StartTaskParams, SteerMode, TaskEvent, TaskHandle } from "./types";

export type ExecutorKind = "pi" | "codex" | "claude";

export function startExecutor(kind: ExecutorKind, given: StartTaskParams): TaskHandle {
  const params = { ...given, env: withLocalBin(given.env) };
  // One reviewer per task (s-rev-1): it owns the task's call budget and its answers. An empty model list is no
  // reviewer, so every gray-zone action asks the owner (k-public-seam-1).
  if (kind === "pi") {
    const { models, maxPerTask } = persisted.reviewer;
    return startPi(params, {
      ...(models.length === 0 ? {} : { reviewer: createReviewer({ models, maxPerTask }) }),
      ...(params.model === undefined ? {} : { model: params.model }),
    });
  }
  if (kind === "claude") return startTask(params);
  throw new Error(`executor ${kind} is not built yet`);
}
