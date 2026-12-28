// k-ptc-1: a restricted, declarative tool batch. A plan is a list of steps (tool name, JSON arguments); a later step may
// take an earlier step's output through `$steps.<id>.text` or `$steps.<id>.json.<dot.path>`. No step runs code: each one
// goes through the caller's guarded `invoke`, so every gate, approval, MCP scope and timeout of a single call still holds.
// Every output is scrubbed (K12) before it is chained, reported or capped.
//
// Caller: `agent/ptc-tool.ts` (`run_tool_batch`). A test passes a fake invoke and its own secret values.
import { scrubSecrets } from "../agent/memory";

export const PTC_TOOL_NAME = "run_tool_batch";
export const PTC_MAX_STEPS = 25;
export const PTC_STEP_OUTPUT_CAP = 8_000;
export const PTC_TOTAL_OUTPUT_CAP = 24_000;
export const PTC_DEFAULT_TIMEOUT_MS = 60_000;

export type PtcStep = { id: string; tool: string; args: Record<string, unknown>; continueOnError?: boolean };
export type PtcPlan = { steps: PtcStep[]; timeoutMs?: number };

/** What the guarded invoker answers: `ok: false` is a refusal or a tool error, and `text` says why. */
export type PtcInvokeResult = { ok: boolean; text: string };
export type PtcInvoke = (tool: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<PtcInvokeResult>;

export type PtcDeps = {
  /** The caller's guarded single-call path; the batch never reaches a tool any other way. */
  invoke: PtcInvoke;
  /** The secret values `scrubSecrets` removes besides its patterns. */
  envValues: readonly string[];
  signal?: AbortSignal;
};

export type PtcStepOutcome = {
  id: string;
  tool: string;
  status: "ok" | "failed" | "skipped";
  /** Scrubbed output or error, cut to `PTC_STEP_OUTPUT_CAP`; empty for a skipped step. */
  text: string;
  truncated: boolean;
};

export type PtcResult = {
  ok: boolean;
  completed: number;
  failed: number;
  aborted: boolean;
  steps: PtcStepOutcome[];
  summaryText: string;
};

/** What a later step may read of an earlier one: its status and its whole scrubbed text. */
export type PtcPrior = ReadonlyMap<string, { status: "ok" | "failed" | "skipped"; text: string }>;

const ID = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const REF_ID = /\$steps\.([A-Za-z][A-Za-z0-9_-]{0,31})/g;
const EXACT = /^\$steps\.([A-Za-z][A-Za-z0-9_-]{0,31})\.(text|json(?:\.([^\s{}]+))?)$/;
const INLINE = /\{\{\s*\$steps\.([A-Za-z][A-Za-z0-9_-]{0,31})\.(text|json(?:\.([^\s{}]+))?)\s*\}\}/g;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

/** The first problem in a value's keys or references, or `undefined`; `known` holds the ids of the steps before it. */
function checkValue(value: unknown, known: ReadonlySet<string>, at: string): string | undefined {
  if (typeof value === "string") {
    for (const match of value.matchAll(REF_ID)) {
      if (!known.has(match[1]!)) return `${at} refers to step ${match[1]}, which is not an earlier step`;
    }
    for (const path of [value.match(EXACT)?.[3], ...[...value.matchAll(INLINE)].map((m) => m[3])]) {
      if (path !== undefined && path.split(".").some((seg) => FORBIDDEN_KEYS.has(seg))) return `${at} uses a forbidden path segment`;
    }
    return undefined;
  }
  if (Array.isArray(value)) {
    for (const [i, item] of value.entries()) {
      const problem = checkValue(item, known, `${at}[${i}]`);
      if (problem !== undefined) return problem;
    }
    return undefined;
  }
  if (typeof value === "object" && value !== null) {
    if (!isPlainObject(value)) return `${at} is not a plain object`;
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_KEYS.has(key)) return `${at} has the forbidden key ${key}`;
      const problem = checkValue(value[key], known, `${at}.${key}`);
      if (problem !== undefined) return problem;
    }
  }
  return undefined;
}

/** A plan the batch may run, or the first reason it may not. */
export function validatePtcPlan(plan: unknown): { ok: true; plan: PtcPlan } | { ok: false; error: string } {
  if (!isPlainObject(plan) || !Array.isArray(plan.steps)) return { ok: false, error: "the plan needs a steps array" };
  const steps: unknown[] = plan.steps;
  if (steps.length < 1 || steps.length > PTC_MAX_STEPS) {
    return { ok: false, error: `a plan has 1 to ${PTC_MAX_STEPS} steps, this one has ${steps.length}` };
  }
  if (plan.timeoutMs !== undefined && (typeof plan.timeoutMs !== "number" || !(plan.timeoutMs > 0))) {
    return { ok: false, error: "timeoutMs must be a positive number" };
  }
  const known = new Set<string>();
  const out: PtcStep[] = [];
  for (const [i, raw] of steps.entries()) {
    if (!isPlainObject(raw)) return { ok: false, error: `step ${i + 1} is not an object` };
    const { id, tool, args, continueOnError } = raw;
    if (typeof id !== "string" || !ID.test(id)) return { ok: false, error: `step ${i + 1} needs an id matching ${ID.source}` };
    if (known.has(id)) return { ok: false, error: `step id ${id} is used twice` };
    if (typeof tool !== "string" || tool.trim() === "") return { ok: false, error: `step ${id} needs a tool name` };
    if (tool === PTC_TOOL_NAME) return { ok: false, error: `step ${id} may not call ${PTC_TOOL_NAME} itself` };
    if (!isPlainObject(args)) return { ok: false, error: `step ${id} needs args as a plain object` };
    if (continueOnError !== undefined && typeof continueOnError !== "boolean") {
      return { ok: false, error: `step ${id}: continueOnError must be true or false` };
    }
    const problem = checkValue(args, known, `step ${id} args`);
    if (problem !== undefined) return { ok: false, error: problem };
    known.add(id);
    out.push({ id, tool, args, ...(continueOnError === undefined ? {} : { continueOnError }) });
  }
  return { ok: true, plan: { steps: out, ...(plan.timeoutMs === undefined ? {} : { timeoutMs: plan.timeoutMs }) } };
}

class RefError extends Error {}

/** The value one reference names, or a `RefError` that says why it has none. */
function lookup(prior: PtcPrior, id: string, kind: string, path: string | undefined): unknown {
  const step = prior.get(id);
  if (step === undefined) throw new RefError(`step ${id} has not run`);
  if (step.status !== "ok") throw new RefError(`step ${id} ${step.status === "failed" ? "failed" : "was skipped"}`);
  if (kind === "text") return step.text;
  let value: unknown;
  try {
    value = JSON.parse(step.text);
  } catch {
    throw new RefError(`the output of step ${id} is not valid JSON`);
  }
  for (const seg of path === undefined ? [] : path.split(".")) {
    if (seg === "" || FORBIDDEN_KEYS.has(seg)) throw new RefError(`the path ${path} has a forbidden segment`);
    if (typeof value !== "object" || value === null || !Object.hasOwn(value, seg)) {
      throw new RefError(`the output of step ${id} has no ${path}`);
    }
    value = (value as Record<string, unknown>)[seg];
  }
  return value;
}

function resolveValue(value: unknown, prior: PtcPrior): unknown {
  if (typeof value === "string") {
    const exact = value.match(EXACT);
    if (exact !== null) return lookup(prior, exact[1]!, exact[2]!.startsWith("json") ? "json" : "text", exact[3]);
    return value.replace(INLINE, (_all, id: string, kind: string, path: string | undefined) => {
      const found = lookup(prior, id, kind.startsWith("json") ? "json" : "text", path);
      return typeof found === "string" ? found : JSON.stringify(found) ?? "null";
    });
  }
  if (Array.isArray(value)) return value.map((item) => resolveValue(item, prior));
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_KEYS.has(key)) throw new RefError(`the key ${key} is forbidden`);
      out[key] = resolveValue((value as Record<string, unknown>)[key], prior);
    }
    return out;
  }
  return value;
}

/** A step's arguments with every reference replaced, or the reason one cannot be. */
export function resolvePtcArgs(
  args: Record<string, unknown>,
  prior: PtcPrior,
): { ok: true; args: Record<string, unknown> } | { ok: false; error: string } {
  try {
    return { ok: true, args: resolveValue(args, prior) as Record<string, unknown> };
  } catch (error) {
    if (error instanceof RefError) return { ok: false, error: error.message };
    throw error;
  }
}

const capStep = (text: string) =>
  text.length > PTC_STEP_OUTPUT_CAP ? { text: text.slice(0, PTC_STEP_OUTPUT_CAP), truncated: true } : { text, truncated: false };

function summarize(steps: PtcStepOutcome[], completed: number, failed: number, stop: string | undefined): string {
  const head = `${PTC_TOOL_NAME}: ${completed} of ${steps.length} steps ok, ${failed} failed${stop === undefined ? "" : `; stopped: ${stop}`}`;
  const body = steps.map((step) => {
    if (step.status === "skipped") return `[${step.id}] ${step.tool} skipped`;
    const cut = step.truncated ? `\n[output truncated at ${PTC_STEP_OUTPUT_CAP} characters]` : "";
    return `[${step.id}] ${step.tool} ${step.status}:\n${step.text}${cut}`;
  });
  const all = [head, ...body].join("\n");
  if (all.length <= PTC_TOTAL_OUTPUT_CAP) return all;
  const marker = `\n[report truncated at ${PTC_TOTAL_OUTPUT_CAP} characters]`;
  return all.slice(0, PTC_TOTAL_OUTPUT_CAP - marker.length) + marker;
}

/** Runs a validated plan's steps in order through `deps.invoke`, within the plan's time (at most 60 s). */
export async function runPtcBatch(plan: PtcPlan, deps: PtcDeps): Promise<PtcResult> {
  const timeoutMs = Math.min(plan.timeoutMs ?? PTC_DEFAULT_TIMEOUT_MS, PTC_DEFAULT_TIMEOUT_MS);
  const control = new AbortController();
  let stop: string | undefined;
  const halt = (why: string) => {
    if (stop === undefined) stop = why;
    control.abort();
  };
  const timer = setTimeout(() => halt(`timed out after ${timeoutMs} ms`), timeoutMs);
  const onAbort = () => halt("aborted");
  if (deps.signal?.aborted) onAbort();
  deps.signal?.addEventListener("abort", onAbort, { once: true });
  const cut = new Promise<PtcInvokeResult>((resolve) =>
    control.signal.addEventListener("abort", () => resolve({ ok: false, text: stop ?? "aborted" }), { once: true }));
  const prior = new Map<string, { status: "ok" | "failed" | "skipped"; text: string }>();
  const steps: PtcStepOutcome[] = [];
  const scrub = (text: string) => scrubSecrets(text, deps.envValues);
  try {
    for (const step of plan.steps) {
      if (control.signal.aborted) break;
      const resolved = resolvePtcArgs(step.args, prior);
      let answer: PtcInvokeResult;
      if (!resolved.ok) answer = { ok: false, text: resolved.error };
      else {
        try {
          answer = await Promise.race([deps.invoke(step.tool, resolved.args, control.signal), cut]);
        } catch (error) {
          answer = { ok: false, text: error instanceof Error ? error.message : String(error) };
        }
      }
      const text = scrub(answer.text);
      const status = answer.ok ? "ok" : "failed";
      prior.set(step.id, { status, text });
      steps.push({ id: step.id, tool: step.tool, status, ...capStep(text) });
      if (!answer.ok && step.continueOnError !== true) {
        if (stop === undefined) stop = `step ${step.id} failed`;
        break;
      }
    }
  } finally {
    clearTimeout(timer);
    deps.signal?.removeEventListener("abort", onAbort);
  }
  for (const step of plan.steps.slice(steps.length)) steps.push({ id: step.id, tool: step.tool, status: "skipped", text: "", truncated: false });
  const completed = steps.filter((s) => s.status === "ok").length;
  const failed = steps.filter((s) => s.status === "failed").length;
  const aborted = control.signal.aborted;
  return { ok: failed === 0 && !aborted && completed === steps.length, completed, failed, aborted, steps, summaryText: scrub(summarize(steps, completed, failed, stop)) };
}
