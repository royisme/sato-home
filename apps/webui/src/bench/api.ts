// The Workbench's reads and writes (k-bench-2): `/api/bench/batches` (`apps/gateway/src/channels/page/bench.ts`,
// `docs/code/interfaces.md` section 12). Each answer is checked once here and passed inward typed. A refusal rejects
// with a `BenchRefusal` that keeps the status; a bad token rejects with `SessionExpired`.
//
// Callers: the pages of `src/bench/`. A test passes its own `fetch` and token.
import type { ChatApiDeps } from "../api";
import { isNumber, isObject, isString } from "../api-validate";
import { failure, SessionExpired } from "../modelsApi";

export type ModelChoice = { provider: string; model: string; thinking: string };
export type BenchRequest = {
  system?: string;
  prompt: string;
  models: ModelChoice[];
  maxTokens?: number;
  repeats: number;
};
export type TokenName = "input" | "output" | "reasoning" | "cacheRead" | "cacheWrite";
export type BenchRun = ModelChoice & {
  modelIndex: number;
  repeat: number;
  status: "finished" | "error" | "stopped";
  stopReason: string;
  error: string | null;
  /** Absent in the list, which carries no answers. */
  answer?: string;
  thinkingSent: string | null;
  firstToken: number | null;
  firstAnswer: number | null;
  total: number | null;
  tokens: Record<TokenName, number | null>;
  answerTps: number | null;
  basis: "answer" | "with-thinking" | null;
  answerTpsReason:
    | "usage_not_reported"
    | "too_few_text_pieces"
    | "span_too_short"
    | "output_not_above_reasoning"
    | null;
  reasoningUnreported: boolean;
  overallTps: number | null;
  charsPerSecond: number | null;
};
export type BenchBatch = {
  id: string;
  at: number;
  request: BenchRequest;
  runs: BenchRun[];
  endedAt: number | null;
  status: "running" | "finished" | "stopped";
};

export class BenchRefusal extends Error {
  constructor(
    reason: string,
    readonly status: number,
  ) {
    super(reason);
  }
}

const isBatch = (value: unknown): value is BenchBatch =>
  isObject(value) &&
  isString(value.id) &&
  isNumber(value.at) &&
  isString(value.status) &&
  isObject(value.request) &&
  isString(value.request.prompt) &&
  Array.isArray(value.request.models) &&
  isNumber(value.request.repeats) &&
  Array.isArray(value.runs);

const isBatches = (value: unknown): value is BenchBatch[] => Array.isArray(value) && value.every(isBatch);

async function send(deps: ChatApiDeps, path: string, init?: RequestInit): Promise<Response> {
  const query = new URLSearchParams({ token: deps.token() }).toString();
  const response = await deps.fetch(`/api/bench/batches${path}?${query}`, init);
  if (response.ok) return response;
  const refused = await failure(response);
  throw refused instanceof SessionExpired ? refused : new BenchRefusal(refused.message, response.status);
}

async function checked<T>(response: Response, valid: (value: unknown) => value is T): Promise<T> {
  const body: unknown = await response.json();
  if (!valid(body)) throw new Error("unexpected answer from /api/bench/batches");
  return body;
}

const one = (id: string) => `/${encodeURIComponent(id)}`;

/** Every batch, newest first; each prompt is cut at 200 characters. */
export const fetchBatches = async (deps: ChatApiDeps) => checked(await send(deps, ""), isBatches);

/** One batch whole, with its answers so far. */
export const fetchBatch = async (deps: ChatApiDeps, id: string) => checked(await send(deps, one(id)), isBatch);

export const startBatch = async (deps: ChatApiDeps, request: BenchRequest) =>
  checked(
    await send(deps, "", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request),
    }),
    isBatch,
  );

export async function stopBatch(deps: ChatApiDeps, id: string): Promise<void> {
  await send(deps, `${one(id)}/stop`, { method: "POST" });
}

export async function removeBatch(deps: ChatApiDeps, id: string): Promise<void> {
  await send(deps, one(id), { method: "DELETE" });
}
