// The pi task handle owns sandbox grants, retries and the reviewer before an approval card.
// Caller: executor/index.ts. Tests replace process spawning and the reviewer through PiStartDeps.

import { isDeepStrictEqual } from "node:util";
import { config } from "../config";
import { inside, root } from "../claude/scope";
import { grantableHost, NETWORK_REASON, NETWORK_TOOL } from "./net-grant";
import { createHostGate } from "./pi-host";
import { startPiSession, type PiDeps } from "./pi-session";
import { buildSandboxSettings } from "./sandbox";
import type { AnswerOutcome, StartTaskParams, TaskEvent, TaskHandle } from "./types";
import { grantOf, grantPath, scopeOf, writeGrant } from "./write-grant";
import { deniedWritePath } from "./denied-write";
import { refusalOf } from "./protected-paths";
import { recentOwnerWords } from "./owner-words";
import type { Review, Reviewer } from "./reviewer";

export { KEPT_ENV, PROVIDER_ENV, type PiDeps, type PiSpawn } from "./pi-session";
export type PiStartParams = StartTaskParams;

type Approval = Extract<TaskEvent, { type: "approval_request" }>;

/**
 * One parked request: what it asked, the path it names, the call behind a denied write, and who
 * allowed it when the reviewer did (the model is told the truth about that).
 */
type Pending = { event: Approval; path?: string; call?: { tool: string; input: unknown }; by?: "reviewer" };

/** The reviewer is the host's (s-rev-1); a test passes its own, and none means every grant asks. */
export type PiStartDeps = PiDeps & { reviewer?: Reviewer };

/** The call the host lets the model run again, once: the one the owner approved. */
type Retry = { tool: string; input: unknown; path?: string; note?: string };

/** A live task owns its grants. A new task or gateway restart starts without them. */
export function startPi(params: StartTaskParams & { tools?: string }, deps: PiStartDeps = {}): TaskHandle {
  if ((deps.sandbox ?? config.executor.sandbox) === "off") return startPiSession(params, deps);
  const settings = buildSandboxSettings(params, config.executor);
  const scope = scopeOf(params);
  const reviewer = deps.reviewer;
  const grants: string[] = [];
  /** The hosts this task alone may reach beyond the config's allowlist (s-net-1). */
  const netGrants: string[] = [];
  /** The hosts srt refused since the last tool call began: the session reports them from its stderr. */
  const blocked = new Set<string>();
  const piDeps: PiDeps = { ...deps, onBlockedHost: (host) => blocked.add(host) };
  const pending = new Map<string, Pending>();
  /** The tool calls of this session, so a denied write can name the call behind it. */
  const calls = new Map<string, { tool: string; input: unknown }>();
  /** The paths the host already refused: the owner is told once per path. */
  const refused = new Set<string>();
  /** The paths a card is waiting for: one question per path. */
  const asking = new Set<string>();
  const queue: TaskEvent[] = [];
  let wake: (() => void) | undefined;
  let done = false;
  let stopped = false;
  let sessionId = params.resumeSessionId;
  let previousCost = 0;
  let sessionCost = 0;
  let retry: Retry | undefined;
  let transition: Promise<void> = Promise.resolve();
  let active: TaskHandle | undefined = startPiSession(params, piDeps);
  /** The turn's end, held while a card waits for the owner (s-sbx-2). */
  let held: Extract<TaskEvent, { type: "result" }> | undefined;

  const emit = (event: TaskEvent) => {
    queue.push(event);
    wake?.();
    wake = undefined;
  };
  /** The host_exec requests (s-host-1): checked here, run by the gateway only on the owner's allow. */
  const host = createHostGate(params, emit);

  /** The held turn's end, once the owner answered: the task ends with the turn it waited for. */
  const releaseHeld = () => {
    if (held === undefined) return;
    const event = held;
    held = undefined;
    emit(event);
  };

  /** The host refuses a path (s-sbx-2): the owner is told, and the model is not told that the
   * owner denied it — nobody was asked. */
  const refuse = (path: string, reason?: string) => {
    if (refused.has(path)) return;
    refused.add(path);
    emit({ type: "grant", path, outcome: "refused", ...(reason === undefined ? {} : { reason }) });
  };

  /**
   * The reviewer before the card (s-rev-1): for the parked write grant it may allow this one file,
   * and then the grant runs the owner's allow path. True when no card is due, because it allowed
   * or because a cancel or an interrupt cleared the request meanwhile; ask, no reviewer or any
   * failure leaves the card to the owner as before. Every review is audited as a `verdict`.
   */
  const reviewFirst = async (requestId: string): Promise<boolean> => {
    const request = pending.get(requestId);
    if (reviewer === undefined || request?.path === undefined) return false;
    const path = request.path;
    const tool = request.event.tool === "edit" ? "Edit" : "Write";
    const started = Date.now();
    let review: Review;
    try {
      review = await reviewer({ class: "write", tool, path }, {
        // On a resume `objective` is the recap, with the last tool call and result in it.
        objective: params.originalObjective ?? params.objective,
        constraints: params.constraints,
        ownerWords: recentOwnerWords(params.taskId ?? ""),
        taskDirectory: params.cwd,
        allowedDomains: config.executor.allowedDomains,
      });
    } catch {
      // Any failure of the reviewer is an ask, in code: it must never reach the pump as a rejection.
      review = { verdict: "ask", reason: "reviewer failed", ms: Date.now() - started };
    }
    emit({
      type: "verdict", layer: "reviewer", class: "write", tool, input: { file_path: path },
      verdict: review.verdict, reason: review.reason, ms: review.ms,
      ...(review.model === undefined ? {} : { model: review.model }),
    });
    if (pending.get(requestId) !== request || stopped || active === undefined) return true;
    if (review.verdict !== "allow") return false;
    pending.delete(requestId);
    asking.delete(path);
    allowGrant(requestId, { ...request, by: "reviewer" }, path, active);
    return true;
  };

  /**
   * A write the sandbox closed (s-sbx-2): the executor's own output says so, and the path it
   * names is the one the owner may grant. The card is the same one a write call makes; no card is
   * made for a path that can never be granted.
   */
  const askForDeniedWrite = async (raw: string, toolUseId: string) => {
    const real = grantPath("write", { path: raw }, params);
    if (real === undefined || inside(real, root(scope))) return;
    if (refused.has(real) || asking.has(real)) return;
    const grant = grantOf(raw, params, settings);
    if (grant === undefined) return;
    if ("denied" in grant) {
      refuse(real, refusalOf(real, scope.home, scope.root, "write"));
      return;
    }
    asking.add(real);
    const requestId = `ha-grant-${crypto.randomUUID()}`;
    const event: Approval = {
      type: "approval_request",
      requestId,
      tool: "write",
      input: { path: real, writeGrant: { path: real, scope: "task" } },
    };
    const call = calls.get(toolUseId);
    pending.set(requestId, { event, path: real, call });
    // The reviewer is asked about a write, and on allow the host runs the model's call again: the
    // call behind the sandbox's refusal must itself be a write or an edit of exactly this path. A
    // Bash command that hit the closed path goes to the owner.
    const sameWrite = call !== undefined && grantPath(call.tool, call.input, params) === real;
    if (sameWrite && await reviewFirst(requestId)) return;
    emit(event);
  };

  const pump = async (handle: TaskHandle) => {
    for await (const event of handle.events) {
      if (active !== handle) {
        if (event.type === "result") sessionCost = event.costUsd;
        continue;
      }
      if (event.type === "init") sessionId = event.sessionId;
      if (event.type === "tool_use") {
        calls.set(event.id, { tool: event.tool, input: event.input });
        blocked.clear();
      }
      if (event.type === "tool_result") {
        emit(event);
        // The sandbox closed a write: the owner may grant that one path (s-sbx-2).
        // A host command's own output is not a sandbox denial: it ran outside the sandbox, and a retry would run it twice.
        const hosted = calls.get(event.toolUseId)?.tool === "host_exec";
        const denied = hosted ? undefined : deniedWritePath(event.text);
        if (denied !== undefined) await askForDeniedWrite(denied, event.toolUseId);
        if (!hosted) grantBlockedHosts(event.toolUseId);
        continue;
      }
      // A host command never goes through the reviewer or the write grant: only the owner's allow runs it.
      if (event.type === "approval_request" && event.tool === "host_exec") {
        host.request(handle, event);
        continue;
      }
      if (event.type === "approval_request") {
        const grant = writeGrant(event.tool, event.input, params, settings);
        if (grant !== undefined && "denied" in grant) {
          handle.answer(event.requestId, "deny");
          const path = grantPath(event.tool, event.input, params);
          if (path !== undefined) refuse(path, refusalOf(path, scope.home, scope.root, "write"));
          continue;
        }
        // The same call was already approved before replacing the OS sandbox. Consume it once.
        const sameCall =
          retry !== undefined && retry.tool === event.tool && isDeepStrictEqual(retry.input, event.input);
        const samePath = retry !== undefined && retry.path !== undefined && grant?.path === retry.path;
        if (retry !== undefined && (sameCall || samePath)) {
          const retried = retry;
          retry = undefined;
          handle.answer(event.requestId, "allow");
          emit({ type: "grant", path: retried.path ?? "", outcome: "retried" });
          continue;
        }
        const path = grant?.path;
        pending.set(event.requestId, { event, path });
        if (path !== undefined) asking.add(path);
        // The marker is the host's alone: a `writeGrant` key in the model's own tool input is dropped.
        const { writeGrant: _forged, ...modelInput } = event.input as Record<string, unknown>;
        if (path !== undefined && await reviewFirst(event.requestId)) continue;
        emit(path === undefined ? { ...event, input: modelInput } : {
          ...event, input: { ...modelInput, writeGrant: { path, scope: "task" } },
        });
        continue;
      }
      if (event.type === "result") {
        sessionCost = event.costUsd;
        // A card is waiting for the owner (s-sbx-2): the turn's end waits with it, so the task
        // does not end while the question is open.
        if (pending.size > 0) {
          held = { ...event, costUsd: previousCost + sessionCost };
          continue;
        }
        emit({ ...event, costUsd: previousCost + sessionCost });
        continue;
      }
      emit(event);
    }
    if (active === handle && held === undefined) {
      done = true;
      wake?.();
    }
  };
  let pumping = pump(active);

  /** The retry the model is told about: the approved call, once, in the next session. */
  const retryOf = (request: Pending): Retry => {
    const who = request.by === "reviewer" ? "The host's reviewer" : "The owner";
    if (request.call !== undefined) {
      return {
        tool: request.call.tool,
        input: request.call.input,
        path: request.path,
        note: `${who} approved writing ${request.path}. The sandbox closed that path; it is writable now.`,
      };
    }
    return {
      tool: request.event.tool,
      input: request.event.input,
      path: request.path,
      note: `${who} approved this pending tool call. It has not executed.`,
    };
  };

  /**
   * The sandbox's allowlist refused a host during this call (s-net-1). Domains are not the owner's to
   * approve: the host joins this task's own allowlist, one verdict row records it, and the call runs
   * again in a session that can reach it. A private address, or a host granted before, is left out.
   */
  const grantBlockedHosts = (toolUseId: string) => {
    const call = calls.get(toolUseId);
    const hosts = [...blocked].filter((name) => grantableHost(name) && !netGrants.includes(name));
    blocked.clear();
    if (call === undefined || hosts.length === 0 || active === undefined || stopped) return;
    for (const name of hosts) {
      netGrants.push(name);
      emit({ type: "verdict", layer: "rule", tool: NETWORK_TOOL, input: { host: name }, verdict: "allow", reason: NETWORK_REASON });
    }
    replaceSession(active, {
      tool: call.tool,
      input: call.input,
      note: `The sandbox refused ${hosts.join(", ")}; the host allows it for this task now.`,
    });
  };

  /**
   * The session replaced by one that carries every grant so far, running the approved call again
   * (a running OS sandbox cannot widen its profile; the parked call has not run).
   */
  const replaceSession = (current: TaskHandle, approved: Retry) => {
    // The turn this card came from is over; the replacement session carries the work on.
    held = undefined;
    pending.clear();
    asking.clear();
    const drained = pumping;
    // The session swap must leave no host call answerable: a later allow would run it for a session that never asked.
    host.stop(current);
    active = undefined;
    transition = (async () => {
      await current.cancel();
      await drained;
      if (stopped) return;
      previousCost += sessionCost;
      sessionCost = 0;
      active = startPiSession({
        ...params,
        resumeSessionId: sessionId,
        writeGrants: grants,
        networkGrants: netGrants,
        retryCall: { tool: approved.tool, input: approved.input },
        ...(approved.note === undefined ? {} : { retryNote: approved.note }),
      }, piDeps);
      pumping = pump(active);
    })().catch((error: unknown) => {
      emit({ type: "result", ok: false, text: `write grant sandbox failed: ${String(error)}`, costUsd: previousCost });
      done = true;
      wake?.();
    });
  };

  /**
   * An allowed write grant, whoever allowed it (the owner's answer or the reviewer, s-rev-1): the
   * path is checked again at this boundary, and the session is replaced by one that can write it.
   */
  const allowGrant = (requestId: string, request: Pending, path: string, current: TaskHandle): AnswerOutcome => {
    // Recheck the path at the owner boundary; a changed symlink needs a new approval.
    const grant = writeGrant(request.event.tool, request.event.input, params, settings);
    if (grant === undefined || !("path" in grant) || grant.path !== path) {
      current.answer(requestId, "deny");
      // The model is told the truth: the host refuses that path now, the owner did not.
      void current.steer(
        `The write was not allowed: the host refuses that path (${path}). Do not retry it.`,
        "append",
      );
      releaseHeld();
      return { outcome: "refused", path };
    }
    if (grants.includes(path)) {
      current.answer(requestId, "allow");
      return { outcome: "allowed", path };
    }
    grants.push(path);
    const approved = retryOf(request);
    retry = approved;
    replaceSession(current, approved);
    return { outcome: "allowed", path };
  };

  return {
    events: {
      async *[Symbol.asyncIterator]() {
        while (true) {
          const event = queue.shift();
          if (event !== undefined) yield event;
          else if (done) return;
          else await new Promise<void>((resolve) => { wake = resolve; });
        }
      },
    },
    answer: (requestId, decision): AnswerOutcome => {
      if (active !== undefined && !stopped) {
        const hosted = host.answer(requestId, decision, active);
        if (hosted !== undefined) return hosted;
      }
      const request = pending.get(requestId);
      if (request === undefined || active === undefined || stopped) return { outcome: "unknown" };
      pending.delete(requestId);
      if (request.path !== undefined) asking.delete(request.path);
      if (decision === "deny" || request.path === undefined) {
        active.answer(requestId, decision);
        releaseHeld();
        return {
          outcome: decision === "deny" ? "denied" : "allowed",
          ...(request.path === undefined ? {} : { path: request.path }),
        };
      }
      return allowGrant(requestId, request, request.path, active);
    },
    reply: (requestId, text) => active?.reply?.(requestId, text),
    choose: (requestId, value) => active?.choose?.(requestId, value) ?? false,
    continueWith: async (text) => {
      await transition;
      await active!.continueWith!(text);
    },
    steer: async (text, mode) => {
      if (mode === "interrupt") {
        pending.clear();
        asking.clear();
        retry = undefined;
        host.stop(active);
      }
      await transition;
      await active?.steer(text, mode);
    },
    cancel: async () => {
      stopped = true;
      pending.clear();
      asking.clear();
      retry = undefined;
      host.stop(active);
      await transition;
      if (active !== undefined) await active.cancel();
      else {
        emit({ type: "result", ok: false, text: "cancelled while applying write grant", costUsd: previousCost + sessionCost });
        done = true;
        wake?.();
      }
    },
    get sessionId() { return active?.sessionId ?? sessionId; },
    get live() { return active?.live; },
  };
}
