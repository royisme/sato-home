import type { Notification, TaskState } from "../types";
import { titleOf, type TaskProgress } from "./task-model";
import type { AnswerAudit, PendingRequest, StartParams, StartResult, TaskController, TaskView } from "./tools";

type MockRequest = {
  id: string;
  taskId: string;
  prompt: string;
  status: "pending" | "approved" | "denied";
};

/** The digest the mock's status view shows: `answer` accepts it and nothing else (i42). */
export const MOCK_DIGEST = "mock";

const terminal = new Set<TaskState>(["completed", "failed", "cancelled"]);

/**
 * The in-memory task backend of m1: enough for the voice loop, the mock completion
 * announcements and the tool tests. m2-c replaces it with the SQLite controller.
 */
export class MockTaskController implements TaskController {
  private readonly tasks = new Map<string, TaskView>();
  /** The card title of each task (s-prog-7): the start_task title, else the objective's first line. */
  private readonly titles = new Map<string, string>();
  private readonly startResults = new Map<string, StartResult>();
  private readonly waiting = new Map<string, MockRequest>();
  private readonly artifacts = new Map<string, string>();
  private focused: string | undefined;
  private nextTask = 0;
  private nextRequest = 0;
  private nextNotification = 0;
  private announceHook: ((notification: Notification) => void | Promise<unknown>) | undefined;

  start(params: StartParams): Promise<StartResult> {
    const first = this.startResults.get(params.requestKey);
    if (first !== undefined) return Promise.resolve(first);

    const active = [...this.tasks.values()].find((task) => !terminal.has(task.state));
    if (active !== undefined) {
      return Promise.resolve({ refused: `task ${active.taskId} is ${active.state}` });
    }

    const taskId = `t-${++this.nextTask}`;
    const createdAt = Date.now();
    const view: TaskView = {
      taskId,
      projectId: "",
      state: "running",
      phase: "mock",
      revision: 1,
      latestEvidence: `started: ${params.objective}`,
      latestEvidenceAt: createdAt,
      createdAt,
      objective: params.objective,
      // The mock has no backend of its own; the page names the config default (db migration 7's).
      executor: "claude",
    };
    this.tasks.set(taskId, view);
    this.titles.set(taskId, titleOf({ title: params.title ?? null, objective: params.objective }));
    this.focused = taskId;
    const result: StartResult = { taskId, state: view.state };
    this.startResults.set(params.requestKey, result);
    return Promise.resolve(result);
  }

  view(taskId?: string): TaskView | undefined {
    const task = this.tasks.get(taskId ?? this.focused ?? "");
    if (task === undefined) return undefined;
    const pending = [...this.waiting.values()].find(
      (request) => request.taskId === task.taskId && request.status === "pending",
    );
    const title =
      this.titles.get(task.taskId) ?? titleOf({ title: null, objective: task.objective ?? "" });
    // The mock has no executor, so its progress is the title and the elapsed minutes (s-prog-7).
    const progress: TaskProgress = terminal.has(task.state)
      ? { title }
      : { title, elapsedMin: Math.floor((Date.now() - task.createdAt) / 60000) };
    // The mock has no action to hash, but the status view and a spoken answer need a digest.
    return pending === undefined
      ? { ...task, progress }
      : { ...task, requestId: pending.id, digest: MOCK_DIGEST, progress };
  }

  /** The approvals the page shows, as the real controller's pending `ha_requests` rows. */
  requests(): PendingRequest[] {
    return [...this.waiting.values()]
      .filter((request) => request.status === "pending")
      .map((request) => ({
        requestId: request.id,
        taskId: request.taskId,
        prompt: request.prompt,
        summary: request.prompt,
        revision: this.tasks.get(request.taskId)?.revision ?? 0,
        digest: MOCK_DIGEST,
        risk: "normal",
      }));
  }

  steer(
    taskId: string,
    text: string,
    mode: "append" | "interrupt",
    expectedRevision: number,
  ): Promise<"received" | "pending" | "conflict"> {
    const task = this.tasks.get(taskId);
    if (task === undefined || (task.state !== "running" && task.state !== "waiting_user")) {
      return Promise.resolve("conflict");
    }
    if (task.revision !== expectedRevision) return Promise.resolve("conflict");
    task.phase = mode === "interrupt" ? "interrupted" : "steering";
    task.latestEvidence = text;
    task.latestEvidenceAt = Date.now();
    task.revision += 1;
    return Promise.resolve("received");
  }

  cancel(
    taskId: string,
    reason: string,
    expectedRevision?: number,
  ): Promise<"cancel_requested" | { refused: string }> {
    const task = this.tasks.get(taskId);
    if (task === undefined) return Promise.resolve({ refused: `unknown task ${taskId}` });
    if (expectedRevision !== undefined && task.revision !== expectedRevision) {
      return Promise.resolve({ refused: "stale" });
    }
    if (task.state === "cancel_requested" || terminal.has(task.state)) {
      return Promise.resolve({ refused: `task ${taskId} is ${task.state}` });
    }
    task.state = "cancel_requested";
    task.latestEvidence = `cancel requested: ${reason}`;
    task.latestEvidenceAt = Date.now();
    task.revision += 1;
    return Promise.resolve("cancel_requested");
  }

  answer(
    requestId: string,
    decision: "allow" | "deny",
    expectedRevision: number,
    expectedDigest: string,
    // The mock stores nothing about the audit: it has no row to write it on (i79).
    _audit: AnswerAudit,
  ): Promise<"approved" | "denied" | { rejected: "expired" | "stale" | "unknown" | "ambiguous" }> {
    const request = this.waiting.get(requestId);
    if (request === undefined) return Promise.resolve({ rejected: "unknown" });
    const task = this.tasks.get(request.taskId);
    if (request.status !== "pending" || task === undefined || task.state !== "waiting_user") {
      return Promise.resolve({ rejected: "stale" });
    }
    // The mock has no action behind a request, but the digest the view showed is still the contract.
    if (expectedDigest !== MOCK_DIGEST) return Promise.resolve({ rejected: "stale" });
    if (task.revision !== expectedRevision) return Promise.resolve({ rejected: "stale" });
    request.status = decision === "allow" ? "approved" : "denied";
    task.state = "running";
    task.latestEvidence = `approval ${request.status}: ${request.prompt}`;
    task.latestEvidenceAt = Date.now();
    task.revision += 1;
    return Promise.resolve(request.status);
  }

  artifact(taskId: string, artifactId: string): { url: string } | { rejected: string } {
    const url = this.artifacts.get(`${taskId}:${artifactId}`);
    return url === undefined ? { rejected: "unknown_artifact" } : { url };
  }

  /** Mock event: the task finished successfully; the returned notification is what `announce` speaks. */
  complete(taskId: string, evidence: string): Notification {
    const task = this.requireTask(taskId);
    task.state = "completed";
    return this.makeNotification(task, "completed", `finished: ${evidence}`);
  }

  /** Mock event: the task failed; the notification outranks a completion. */
  fail(taskId: string, evidence: string): Notification {
    const task = this.requireTask(taskId);
    task.state = "failed";
    return this.makeNotification(task, "failed", `failed: ${evidence}`);
  }

  /** Mock event: the task waits for an approval; answer it by the returned request id. */
  requestApproval(taskId: string, prompt: string): { requestId: string; notification: Notification } {
    const task = this.requireTask(taskId);
    const request: MockRequest = {
      id: `r-${++this.nextRequest}`,
      taskId,
      prompt,
      status: "pending",
    };
    this.waiting.set(request.id, request);
    task.state = "waiting_user";
    task.latestEvidence = `waiting for approval: ${prompt}`;
    task.latestEvidenceAt = Date.now();
    return {
      requestId: request.id,
      notification: this.makeNotification(task, "approval_needed", `needs approval: ${prompt}`, request.id),
    };
  }

  registerArtifact(taskId: string, artifactId: string, url: string): void {
    this.artifacts.set(`${taskId}:${artifactId}`, url);
  }

  /** The one announcement path the loop installs; a reminder would go through it too (p-e). */
  announceThrough(announce: (notification: Notification) => void | Promise<unknown>): void {
    this.announceHook = announce;
  }

  async announce(notification: Notification): Promise<void> {
    await this.announceHook?.(notification);
  }

  private requireTask(taskId: string) {
    const task = this.tasks.get(taskId);
    if (task === undefined) throw new Error(`unknown mock task ${taskId}`);
    return task;
  }

  private makeNotification(
    task: TaskView,
    kind: Notification["kind"],
    text: string,
    requestId?: string,
  ): Notification {
    task.revision += 1;
    task.latestEvidence = text;
    task.latestEvidenceAt = Date.now();
    return {
      id: `n-${++this.nextNotification}`,
      taskId: task.taskId,
      revision: task.revision,
      kind,
      ...(requestId === undefined ? {} : { requestId }),
      text: `task ${task.taskId} ${text}`,
    };
  }
}
