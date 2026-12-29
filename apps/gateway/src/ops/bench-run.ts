// The Workbench runner (k-bench-1), built by wiring/channels.ts for the page's bench routes.
// The registry, monotonic clock and store are seams for running measurements without a real provider.
import { randomUUID } from "node:crypto";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { clampThinkingLevel, type Models } from "@earendil-works/pi-ai/models";
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { REDACTED, scrubSecrets } from "../agent/memory";
import { splitReasoning } from "../agent/reasoning-split";
import { SECRET_VALUE_MIN } from "../config/shared-keys";
import { createBenchStore, type BenchBatch, type BenchModel, type BenchRequest, type BenchRun } from "./bench-store";
import { createStageLog, type Stage } from "./log";
import { recordPrompt } from "./prompt-record";

/** Below these thresholds, timing individual pieces is too noisy to report an answer rate. */
const MIN_TEXT_PIECES = 10;
const MIN_SPAN_MS = 500;

const replaceKeys = (text: string, keys: readonly string[]): string =>
  keys.reduce((kept, key) => kept.replaceAll(key, REDACTED), text);

function savedRequest(request: BenchRequest, keys: readonly string[]): BenchRequest {
  return {
    ...request,
    prompt: replaceKeys(request.prompt, keys),
    ...(request.system === undefined ? {} : { system: replaceKeys(request.system, keys) }),
  };
}

function speeds(
  tokens: BenchRun["tokens"], run: Pick<BenchRun, "firstToken" | "firstAnswer" | "lastAnswer" | "total" | "textPieces">,
  sawThinking: boolean, thinkingSent: BenchRun["thinkingSent"], answer: string,
) {
  const { output, reasoning } = tokens;
  const withThinking = reasoning === null && sawThinking;
  const first = withThinking ? run.firstToken : run.firstAnswer;
  const span = first === null || run.lastAnswer === null ? 0 : run.lastAnswer - first;
  const answerTpsReason = output === null ? "usage_not_reported"
    : reasoning !== null && reasoning > 0 && output <= reasoning ? "output_not_above_reasoning"
    : run.textPieces < MIN_TEXT_PIECES ? "too_few_text_pieces" : span < MIN_SPAN_MS ? "span_too_short" : null;
  const seconds = (run.total ?? 0) / 1000;
  return {
    answerTpsReason,
    answerTps: answerTpsReason === null && output !== null ? (output - (reasoning ?? 0)) * 1000 / span : null,
    basis: answerTpsReason === null ? withThinking ? "with-thinking" : "answer" : null,
    reasoningUnreported: !sawThinking && (reasoning === null || reasoning === 0) && thinkingSent !== null && thinkingSent !== "off",
    overallTps: output !== null && seconds > 0 ? output / seconds : null,
    charsPerSecond: output === null && seconds > 0 ? Array.from(answer).length / seconds : null,
  } as const;
}

type BenchDeps = {
  database: SqliteDatabase;
  models: Pick<Models, "getModel" | "streamSimple">;
  secretValues(): readonly string[];
  promptDir: string;
  now?: () => number;
  onStage?: Stage;
};

async function measure(
  deps: BenchDeps, now: () => number, request: BenchRequest, modelIndex: number, repeat: number,
  signal: AbortSignal, keys: () => string[],
): Promise<BenchRun> {
  const ref = request.models[modelIndex]!;
  let thinkingSent: BenchRun["thinkingSent"] = null;
  let clockStart: number | null = null;
  let firstToken: number | null = null;
  let firstAnswer: number | null = null;
  let lastAnswer: number | null = null;
  let textPieces = 0;
  let sawThinking = false;
  let answer = "";
  let terminal: AssistantMessage | undefined;
  let failure: string | null = null;

  try {
    const model = deps.models.getModel(ref.provider, ref.model);
    if (model === undefined) throw new Error("model is not registered");
    thinkingSent = ref.thinking === "off" ? "off" : clampThinkingLevel(model, ref.thinking);
    const secrets = keys();
    // k-bench-1: measure exactly what the owner typed. Only retained copies pass through the key rule.
    const { system, prompt } = request;
    const at = Date.now();
    const messages: Message[] = [];
    if (system !== undefined) messages.push({ role: "system", content: system, timestamp: at });
    messages.push({ role: "user", content: prompt, timestamp: at });
    recordPrompt({ kind: "bench", model: `${ref.provider}/${ref.model}`,
      system: replaceKeys(system ?? "", secrets), input: replaceKeys(prompt, secrets), tools: [], historyCount: 0 }, deps.promptDir);

    clockStart = now();
    const stream = deps.models.streamSimple(model, { messages }, {
      ...(thinkingSent === "off" ? {} : { reasoning: thinkingSent }),
      ...(request.maxTokens === undefined ? {} : { maxTokens: request.maxTokens }),
      onPayload: (payload, given) => splitReasoning(given, payload),
      maxRetries: 0, cacheRetention: "none", disableContinuation: true, signal,
    });
    for await (const event of stream) {
      if ((event.type === "thinking_delta" || event.type === "text_delta") && event.delta !== "") {
        const elapsed = now() - clockStart;
        firstToken ??= elapsed;
        if (event.type === "text_delta") {
          firstAnswer ??= elapsed;
          lastAnswer = elapsed;
          textPieces++;
          answer += event.delta;
        } else {
          sawThinking = true;
        }
      }
      if (event.type === "done") terminal = event.message;
      if (event.type === "error") terminal = event.error;
    }
    failure = terminal?.errorMessage ?? (terminal === undefined ? "the stream ended without a result" : null);
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  }

  const times = { firstToken, firstAnswer, lastAnswer, total: clockStart === null ? null : now() - clockStart, textPieces };
  const usage = terminal?.usage;
  const reported = usage !== undefined && (usage.output !== 0 || textPieces === 0) ? usage : undefined;
  const reasoning = reported?.reasoning;
  const tokens = {
    input: reported?.input ?? null, output: reported?.output ?? null,
    reasoning: reasoning === 0 && sawThinking ? null : reasoning ?? null,
    cacheRead: reported?.cacheRead ?? null, cacheWrite: reported?.cacheWrite ?? null,
  };
  const stopReason = terminal?.stopReason ?? (signal.aborted ? "aborted" : "error");
  const stopped = signal.aborted || stopReason === "aborted";
  const secrets = keys();
  return {
    ...ref, modelIndex, repeat, thinkingSent, ...times, tokens, ...speeds(tokens, times, sawThinking, thinkingSent, answer),
    stopReason, status: stopped ? "stopped" : stopReason === "error" ? "error" : "finished",
    error: stopped || failure === null ? null : scrubSecrets(replaceKeys(failure, secrets), secrets),
    answer: replaceKeys(answer, secrets),
  };
}

export type Bench = ReturnType<typeof createBench>;

export function createBench(deps: BenchDeps) {
  const store = createBenchStore(deps.database);
  const now = deps.now ?? (() => performance.now());
  const onStage = deps.onStage ?? createStageLog("ops/bench-run.ts");
  let active: { id: string; controller: AbortController } | undefined;

  return {
    async start(request: BenchRequest): Promise<BenchBatch | undefined> {
      if (active !== undefined) return undefined;
      const id = randomUUID();
      const at = Date.now();
      const abort = new AbortController();
      const knownKeys = new Set<string>();
      const keys = () => {
        for (const key of deps.secretValues()) if (key.length >= SECRET_VALUE_MIN) knownKeys.add(key);
        // A provider key may be rotated while another provider is still streaming it back.
        return [...knownKeys].sort((a, b) => b.length - a.length);
      };
      const saved = savedRequest(request, keys());
      active = { id, controller: abort };
      try {
        await store.insert(id, at, saved);
      } catch (error) {
        active = undefined;
        throw error;
      }

      const byProvider = new Map<string, number[]>();
      for (const [index, model] of request.models.entries()) {
        const lane = byProvider.get(model.provider) ?? [];
        lane.push(index);
        byProvider.set(model.provider, lane);
      }
      const runs: BenchRun[] = [];
      // Each lane persists its result before making the next call. SQLite queues the snapshots in that order.
      void Promise.allSettled([...byProvider.values()].map(async (lane) => {
        try {
          for (const index of lane) {
            for (let repeat = 1; repeat <= request.repeats; repeat++) {
              if (abort.signal.aborted) return;
              runs.push(await measure(deps, now, request, index, repeat, abort.signal, keys));
              await store.save(id, runs);
            }
          }
        } catch (error) {
          abort.abort();
          throw error;
        }
      })).then(async (lanes) => {
        if (lanes.some((lane) => lane.status === "rejected")) {
          onStage("bench_store_failed", { id });
          return;
        }
        await store.save(id, runs, Date.now());
      }).catch(() => onStage("bench_store_failed", { id })).finally(() => { active = undefined; });

      return { id, at, request: saved, runs: [], endedAt: null, status: "running" };
    },
    list: () => store.list(active?.id),
    get: (id: string) => store.get(id, active?.id),
    stop: (id: string): boolean => {
      if (active?.id !== id) return false;
      active.controller.abort();
      return true;
    },
    remove: async (id: string) => active?.id === id ? "running" : await store.remove(id) === 0 ? "missing" : "removed",
  };
}
