// Cross-day proactive proposal cards backed by isolated staging workspaces (k-proactive-1):
// `createProposal` snapshots the real staging diff hash and checked `applyArgv` into `ha_requests`
// (`kind = 'proposal'`, default 72h TTL) and `ha_proposals` with zero idle executor process,
// delivering by urgency (`ambient`, `inbox`, `interrupt`). `settleProposal` applies the verified
// patch or incremental manifest delta and/or `shell: false` argv on owner `allow`, or cleans up the
// staging workspace on `deny` and expiry, always ending the task in a truthful terminal state.
//
// Callers: `agent/tasks.ts`, `agent/approvals.ts`, `agent/proposal-tools.ts`, tests.

import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { SqliteDatabase, SqliteExecutor } from "@earendil-works/pi-durable/storage/sqlite";
import { emitAttentionChanged } from "../channels/page/attention-events";
import { hardStop } from "../claude/hard-stops";
import { decide } from "../claude/policy";
import { KEPT_ENV } from "../executor/pi";
import { selfInputRow } from "../ops/wake";
import type { Notifier } from "../reach/notify";
import type { Notification, TaskState } from "../types";
import { formatProposalText } from "./approval-summary";
import { actionDigest } from "./approvals";
import { envSecretValues, scrubSecrets } from "./memory";
import {
  cleanupStagingPath,
  isInsideRoot,
  prepareTaskStaging,
  type StagingInfo,
  type StagingTreeLimits,
} from "./staging";
import { applyStagingToTarget, snapshotStaging } from "./staging-apply";
import { nextSeq, taskDirectory, TERMINAL_SQL, TERMINAL_STATES } from "./task-model";

export { cleanupStagingPath, prepareTaskStaging, type StagingInfo, type StagingTreeLimits };

export type ProposalUrgency = "ambient" | "inbox" | "interrupt";

/** Default proposal TTL: 72 hours across days so unattended work waits calmly for the owner. */
export const DEFAULT_PROPOSAL_TTL_HOURS = 72;
const MAX_TTL_HOURS = 168;
const APPLY_TIMEOUT_MS = 60_000;
const OUTPUT_LIMIT = 4000;

export type CreateProposalParams = {
  title: string;
  summary: string;
  conv: string | null;
  taskId?: string;
  targetDir?: string;
  applyArgv?: string[];
  urgency?: ProposalUrgency;
  ttlHours?: number;
};

export type ProposalHostDeps = {
  database: SqliteDatabase;
  root: string;
  home?: string;
  notifier?: Pick<Notifier, "enqueue">;
  announce?(notification: Notification): void | Promise<unknown>;
  now(): number;
};

export async function createProposal(
  deps: ProposalHostDeps,
  params: CreateProposalParams,
): Promise<{ ok: true; requestId: string; taskId: string; expiresAt: number; diffPreview: string } | { ok: false; refused: string }> {
  const checkedDir = taskDirectory(deps.root, params.targetDir);
  if ("refused" in checkedDir) return { ok: false, refused: checkedDir.refused };
  let targetDir = checkedDir.cwd;
  let stagingDir: string | undefined;

  if (params.taskId !== undefined) {
    const taskRow = await deps.database.get<{ id: string; state: TaskState; worktree_path: string | null }>(
      "SELECT id, state, worktree_path FROM ha_tasks WHERE id = ?",
      params.taskId,
    );
    if (taskRow === undefined) return { ok: false, refused: `unknown task ${params.taskId}` };
    if (!TERMINAL_STATES.includes(taskRow.state)) {
      return {
        ok: false,
        refused: `task ${params.taskId} is still ${taskRow.state}; wait until it finishes before proposing.`,
      };
    }
    const createdEvent = await deps.database.get<{ payload: string }>(
      "SELECT payload FROM ha_task_events WHERE task = ? AND kind = 'created' ORDER BY seq LIMIT 1",
      params.taskId,
    );
    if (createdEvent !== undefined) {
      const parsed = JSON.parse(createdEvent.payload) as { cwd?: string; targetDir?: string; isolated?: boolean };
      if (parsed.isolated === true && typeof parsed.cwd === "string") stagingDir = parsed.cwd;
      if (typeof parsed.targetDir === "string" && params.targetDir === undefined) targetDir = parsed.targetDir;
    }
    if (stagingDir === undefined && taskRow.worktree_path !== null) {
      const stagingBase = join(realpathSync(deps.root), "staging");
      if (isInsideRoot(stagingBase, resolve(taskRow.worktree_path))) stagingDir = resolve(taskRow.worktree_path);
    }
  }

  if (stagingDir === undefined && (params.applyArgv === undefined || params.applyArgv.length === 0)) {
    return { ok: false, refused: "give an isolated task_id with staged changes or a non-empty apply_argv." };
  }

  if (params.applyArgv !== undefined && params.applyArgv.length > 0) {
    const commandText = params.applyArgv.join(" ");
    const stop = hardStop(commandText);
    if (stop?.decision === "deny") {
      return { ok: false, refused: `apply_argv blocked by policy (${stop.reason})` };
    }
    const verdict = decide("Bash", { command: commandText }, {
      cwd: targetDir,
      root: deps.root,
      home: deps.home ?? homedir(),
      open: true,
    });
    if (verdict.decision === "deny") {
      return { ok: false, refused: `apply_argv blocked by policy (${verdict.reason})` };
    }
  }

  const snap = stagingDir === undefined ? { preview: "(command only)", hash: "none" } : snapshotStaging(deps.root, stagingDir, targetDir);
  const urgency: ProposalUrgency = params.urgency ?? "inbox";
  const ttlHours = Math.min(MAX_TTL_HOURS, Math.max(1, params.ttlHours ?? DEFAULT_PROPOSAL_TTL_HOURS));
  const at = deps.now();
  const expiresAt = at + ttlHours * 3600_000;
  const requestId = `prop-${crypto.randomUUID()}`;

  const actionPayload = {
    title: params.title,
    summary: params.summary,
    diffPreview: snap.preview,
    diffHash: snap.hash,
    targetDir,
    ...(stagingDir === undefined ? {} : { stagingDir }),
    ...(params.applyArgv === undefined ? {} : { applyArgv: params.applyArgv }),
    urgency,
  };
  const prompt = formatProposalText(actionPayload);

  const committed = await deps.database.transaction(async (tx): Promise<{ taskId: string; revision: number } | { refused: string }> => {
    let taskId = params.taskId;
    let revision = 1;
    if (taskId === undefined) {
      taskId = crypto.randomUUID();
      await tx.run(
        `INSERT INTO ha_tasks
          (id, project, request_key, objective, constraints, acceptance, state, revision,
           executor, started_via, last_evidence_text, last_evidence_at, created_at, title, conv, hop)
         VALUES (?, '', ?, ?, '[]', '[]', 'waiting_user', 1, 'pi', 'wake', ?, ?, ?, ?, ?, 0)`,
        taskId,
        `proposal:${requestId}`,
        params.summary,
        `proposal pending: ${params.title}`,
        at,
        at,
        params.title.slice(0, 30),
        params.conv,
      );
    } else {
      const cur = await tx.get<{ revision: number; state: TaskState }>(
        "SELECT revision, state FROM ha_tasks WHERE id = ?",
        taskId,
      );
      if (cur === undefined) return { refused: `unknown task ${taskId}` };
      if (!TERMINAL_STATES.includes(cur.state)) {
        return { refused: `task ${taskId} is still ${cur.state}; wait until it finishes before proposing.` };
      }
      revision = cur.revision + 1;
      const updated = await tx.runCounted(
        `UPDATE ha_tasks SET state = 'waiting_user', revision = ?, last_evidence_text = ?, last_evidence_at = ?
          WHERE id = ? AND state IN (${TERMINAL_SQL})`,
        revision,
        `proposal pending: ${params.title}`,
        at,
        taskId,
      );
      if (updated !== 1) {
        return { refused: `task ${taskId} is no longer finished.` };
      }
    }
    const digest = actionDigest({ tool: "proposal", input: actionPayload, taskId, taskRevision: revision });
    await tx.run(
      `INSERT INTO ha_requests
        (id, task, kind, task_revision, tool, input_redacted, action_digest, spoken_prompt,
         status, expires_at, created_at)
       VALUES (?, ?, 'proposal', ?, 'propose_action', ?, ?, ?, 'pending', ?, ?)`,
      requestId,
      taskId,
      revision,
      JSON.stringify(actionPayload),
      digest,
      prompt,
      expiresAt,
      at,
    );
    await tx.run(
      `INSERT INTO ha_proposals
        (request_id, task_id, title, summary, diff_preview, staging_dir, target_dir, apply_argv, urgency, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      requestId,
      taskId,
      params.title,
      params.summary,
      snap.preview,
      stagingDir ?? null,
      targetDir,
      params.applyArgv === undefined ? null : JSON.stringify(params.applyArgv),
      urgency,
      at,
    );
    return { taskId, revision };
  });
  if ("refused" in committed) return { ok: false, refused: committed.refused };

  emitAttentionChanged();
  if (urgency !== "ambient" && deps.notifier !== undefined) {
    const notification = await deps.notifier.enqueue({
      id: `n-${crypto.randomUUID()}`,
      taskId: committed.taskId,
      revision: committed.revision,
      kind: "approval_needed",
      requestId,
      priority: urgency === "interrupt" ? 1 : 2,
      expiresAt,
      text: prompt,
    });
    if (urgency === "interrupt") await deps.announce?.(notification);
  }
  return { ok: true, requestId, taskId: committed.taskId, expiresAt, diffPreview: snap.preview };
}

type StoredProposal = {
  request_id: string;
  task_id: string;
  title: string;
  staging_dir: string | null;
  target_dir: string | null;
  apply_argv: string | null;
  input_redacted: string | null;
};

/** Executes or discards a proposal after `SqliteTaskController.answer` commits the owner's decision. */
export async function settleProposal(
  deps: ProposalHostDeps,
  requestId: string,
  decision: "allow" | "deny",
): Promise<"approved" | "denied" | "refused"> {
  const row = await deps.database.get<StoredProposal>(
    `SELECT p.request_id, p.task_id, p.title, p.staging_dir, p.target_dir, p.apply_argv, r.input_redacted
       FROM ha_proposals p JOIN ha_requests r ON r.id = p.request_id
      WHERE p.request_id = ?`,
    requestId,
  );
  if (row === undefined) {
    const orphan = await deps.database.get<{ task: string }>("SELECT task FROM ha_requests WHERE id = ?", requestId);
    if (orphan !== undefined) {
      await recordProposalOutcome(
        deps,
        orphan.task,
        requestId,
        decision === "allow" ? "failed" : "cancelled",
        decision === "allow" ? "Proposal failed: proposal metadata row is missing." : "Proposal denied.",
      );
    }
    return decision === "allow" ? "refused" : "denied";
  }

  try {
    if (decision === "deny") {
      cleanupStagingPath(deps.root, row.staging_dir, row.target_dir);
      await recordProposalOutcome(deps, row.task_id, requestId, "cancelled", `Proposal "${row.title}" denied by owner.`);
      return "denied";
    }

    const targetDir = row.target_dir ?? deps.root;
    const expectedHash = (() => {
      try {
        return row.input_redacted === null ? undefined : (JSON.parse(row.input_redacted) as { diffHash?: string }).diffHash;
      } catch {
        return undefined;
      }
    })();

    const logs: string[] = [];
    let failed = false;

    if (row.staging_dir !== null) {
      if (!existsSync(row.staging_dir)) {
        failed = true;
        logs.push("refused: staged workspace no longer exists.");
      } else {
        const applied = applyStagingToTarget(deps.root, row.staging_dir, targetDir, expectedHash);
        if (!applied.ok) failed = true;
        logs.push(applied.log);
      }
    }

    if (!failed && row.apply_argv !== null) {
      const argv = JSON.parse(row.apply_argv) as string[];
      if (argv.length > 0) {
        const safeEnv: Record<string, string> = {};
        for (const key of KEPT_ENV) {
          if (process.env[key] !== undefined) safeEnv[key] = process.env[key]!;
        }
        const res = spawnSync(argv[0]!, argv.slice(1), {
          cwd: targetDir,
          shell: false,
          env: safeEnv,
          encoding: "utf8",
          timeout: APPLY_TIMEOUT_MS,
        });
        const combined = scrubSecrets(`${res.stdout ?? ""}${res.stderr ?? ""}`.trim(), envSecretValues()).slice(0, OUTPUT_LIMIT);
        if (res.error !== undefined || res.status !== 0) {
          failed = true;
          logs.push(`command exited ${res.status ?? "error"}: ${res.error?.message ?? combined}`);
        } else {
          logs.push(`command succeeded${combined === "" ? "." : `: ${combined}`}`);
        }
      }
    }

    if (!failed) cleanupStagingPath(deps.root, row.staging_dir, row.target_dir);
    const summary = `Proposal "${row.title}" ${failed ? "failed" : "applied"}: ${logs.join(" ")}`;
    await recordProposalOutcome(deps, row.task_id, requestId, failed ? "failed" : "completed", summary);
    return failed ? "refused" : "approved";
  } catch (error) {
    const reason = scrubSecrets(error instanceof Error ? error.message : String(error), envSecretValues()).slice(0, 400);
    await recordProposalOutcome(deps, row.task_id, requestId, "failed", `Proposal "${row.title}" failed: ${reason}`);
    return "refused";
  }
}

async function recordProposalOutcome(
  deps: ProposalHostDeps,
  taskId: string,
  requestId: string,
  finalState: "completed" | "failed" | "cancelled",
  outcomeText: string,
): Promise<void> {
  const at = deps.now();
  await deps.database.transaction(async (tx) => {
    await tx.run("UPDATE ha_proposals SET applied_result = ? WHERE request_id = ?", outcomeText, requestId);
    const seq = await nextSeq(tx, taskId);
    await tx.run(
      "INSERT INTO ha_task_events (task, seq, kind, payload, created_at) VALUES (?, ?, 'result', ?, ?)",
      taskId,
      seq,
      JSON.stringify({ type: "result", ok: finalState === "completed", text: outcomeText }),
      at,
    );
    await tx.run(
      "UPDATE ha_tasks SET state = ?, revision = revision + 1, last_evidence_text = ?, last_evidence_at = ? WHERE id = ?",
      finalState,
      outcomeText.slice(0, 240),
      at,
      taskId,
    );
  });
  emitAttentionChanged();
  if (deps.notifier !== undefined) {
    try {
      const row = await deps.notifier.enqueue(selfInputRow(`self:proposal:${requestId}`, "wake", `[proposal] ${outcomeText}`));
      await deps.announce?.(row);
    } catch {
      // Delivery errors never leave a settled proposal task in `running`.
    }
  }
}

/** Ends an expired proposal's task in `cancelled` with a truthful outcome inside `Approvals.expireDue`'s transaction. */
export async function expireProposalInTx(
  tx: SqliteExecutor,
  requestId: string,
  taskId: string,
  at: number,
): Promise<void> {
  const prop = await tx.get<{ title: string }>("SELECT title FROM ha_proposals WHERE request_id = ?", requestId);
  const outcomeText = `Proposal "${prop?.title ?? requestId}" expired without approval; staged workspace cleaned.`;
  await tx.run("UPDATE ha_proposals SET applied_result = ? WHERE request_id = ?", outcomeText, requestId);
  const seq = await nextSeq(tx, taskId);
  await tx.run(
    "INSERT INTO ha_task_events (task, seq, kind, payload, created_at) VALUES (?, ?, 'result', ?, ?)",
    taskId,
    seq,
    JSON.stringify({ type: "result", ok: false, text: outcomeText }),
    at,
  );
  await tx.run(
    `UPDATE ha_tasks SET state = 'cancelled', revision = revision + 1, last_evidence_text = ?, last_evidence_at = ?
      WHERE id = ? AND state = 'waiting_user'`,
    outcomeText.slice(0, 240),
    at,
    taskId,
  );
}

/** Cleans staging directories for expired proposal requests during the periodic expiry sweep. */
export async function cleanupExpiredProposals(database: SqliteDatabase, root: string, requestIds: readonly string[]): Promise<void> {
  for (const id of requestIds) {
    const row = await database.get<{ staging_dir: string | null; target_dir: string | null }>(
      "SELECT staging_dir, target_dir FROM ha_proposals WHERE request_id = ?",
      id,
    );
    if (row !== undefined) cleanupStagingPath(root, row.staging_dir, row.target_dir);
  }
}
