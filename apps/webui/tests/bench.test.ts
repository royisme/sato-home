// Purpose: the Workbench (k-bench-2): its three addresses, that nothing is sent before Run, a model id cut at its
// first slash, medians over finished runs only, a failed or empty number never shown as 0, sorting, a Run refused
// with 409, a batch cut off by a restart, and reading that stops when a batch has ended. No model is called.
import { renderToString } from "@solidjs/web";
import { createComponent } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type BenchBatch, BenchRefusal, type BenchRun, fetchBatch, startBatch } from "../src/bench/api";
import { BatchView, problemOf } from "../src/bench/BenchBatch";
import { BenchForm } from "../src/bench/BenchForm";
import { BenchHome } from "../src/bench/BenchHome";
import { BenchTable } from "../src/bench/BenchTable";
import { watchBatch } from "../src/bench/batchWatch";
import { checkDraft, choiceOf, DRAFT_KEY, draftOf, EMPTY_DRAFT, measureModel, readDraft } from "../src/bench/draft";
import { pressSort, sortSummaries, summarize } from "../src/bench/numbers";
import { convOfHash, libraryHash, libraryOfHash } from "../src/route";
import { ourText } from "../src/text";

const noop = () => {};

const run = (modelIndex: number, repeat: number, over: Partial<BenchRun> = {}): BenchRun => ({
  provider: "north",
  model: `m${modelIndex}`,
  thinking: "off",
  modelIndex,
  repeat,
  status: "finished",
  stopReason: "stop",
  error: null,
  thinkingSent: "off",
  firstToken: 400,
  firstAnswer: 900,
  total: 2000,
  tokens: { input: 10, output: 100, reasoning: 0, cacheRead: 5, cacheWrite: 0 },
  answerTps: 100,
  basis: "answer",
  answerTpsReason: null,
  reasoningUnreported: false,
  overallTps: 90,
  charsPerSecond: 300,
  ...over,
});

const batch = (names: string[], repeats: number, runs: BenchRun[], over: Partial<BenchBatch> = {}): BenchBatch => ({
  id: "b1",
  at: 1,
  request: { prompt: "why", models: names.map((model) => ({ provider: "north", model, thinking: "off" })), repeats },
  runs,
  endedAt: 2,
  status: "finished",
  ...over,
});

const failedRun = (modelIndex: number, repeat: number) =>
  run(modelIndex, repeat, {
    status: "error",
    error: "over the limit",
    answerTps: null,
    basis: null,
    overallTps: 0,
    charsPerSecond: null,
    firstToken: null,
    firstAnswer: null,
    total: null,
    thinkingSent: null,
  });

const table = (of: BenchBatch) =>
  renderToString(() =>
    createComponent(BenchTable, {
      locale: "en",
      summaries: of.request.models.map((ref, index) => summarize(of, index, ref)),
    }),
  );

/** The words a reader sees: markup and hydration marks removed. */
const seen = (html: string) =>
  html
    .replace(/<!--[^>]*-->/g, "")
    .replace(/<[^>]+>/g, "|")
    .replace(/\|+/g, "|");
const rowsOf = (html: string) => html.split("<tr").slice(1).map(seen);

function store() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
  };
}

function recorder(status: number, body: unknown) {
  const methods: string[] = [];
  return {
    methods,
    deps: {
      token: () => "t",
      fetch: async (_url: string, init?: RequestInit) => {
        methods.push(init?.method ?? "GET");
        return new Response(JSON.stringify(body), { status });
      },
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("addresses", () => {
  it("parses the page, one batch and a comparison", () => {
    expect(libraryOfHash("#/bench")).toEqual({ page: "bench", key: null });
    expect(libraryOfHash(libraryHash("bench", "a b"))).toEqual({ page: "bench", key: "a b" });
    expect(libraryOfHash("#/bench/a/b")).toEqual({ page: "bench", key: "a", other: "b" });
    for (const hash of ["#/bench/", "#/bench/a/", "#/bench/a/b/c", "#/memory/a/b"]) {
      expect(libraryOfHash(hash)).toBeNull();
    }
  });

  it("never reads a room's address as one of them", () => {
    for (const conv of ["telegram", "self", "thread:bench"]) {
      const hash = `#/${encodeURIComponent(conv)}`;
      expect(libraryOfHash(hash)).toBeNull();
      expect(convOfHash(hash)).toBe(conv);
    }
  });
});

describe("nothing is sent before Run", () => {
  it("opening the page only reads", async () => {
    vi.stubGlobal("window", { location: { hash: "#/bench" } });
    const { methods, deps } = recorder(200, []);
    renderToString(() => createComponent(BenchHome, { locale: "en", deps }));
    await Promise.resolve();
    expect(methods.length).toBeGreaterThan(0);
    expect(methods.every((method) => method === "GET")).toBe(true);
  });

  it("Run again reads the batch whole and fills the settings", async () => {
    const whole = batch(["m0"], 3, []);
    const { methods, deps } = recorder(200, whole);
    const draft = draftOf((await fetchBatch(deps, "b1")).request);
    expect(draft).toMatchObject({ prompt: "why", repeats: "3", maxTokens: "" });
    expect(methods).toEqual(["GET"]);
  });

  it("Measure writes this model alone and keeps the other settings", () => {
    const storage = store();
    storage.setItem(DRAFT_KEY, JSON.stringify({ ...EMPTY_DRAFT, prompt: "why", repeats: "5" }));
    measureModel(storage, "harbor/openlab/tern");
    expect(readDraft(storage)).toMatchObject({
      prompt: "why",
      repeats: "5",
      models: [{ provider: "harbor", model: "openlab/tern", thinking: "off" }],
    });
  });

  it("cuts a model id at the first slash and checks what Run needs", () => {
    expect(choiceOf("harbor/openlab/tern")).toEqual({ provider: "harbor", model: "openlab/tern" });
    expect(checkDraft(EMPTY_DRAFT).ready).toBe(false);
  });

  it("the form shows what is missing and holds Run", () => {
    const html = renderToString(() =>
      createComponent(BenchForm, {
        locale: "en",
        draft: EMPTY_DRAFT,
        offered: null,
        sending: false,
        refusal: null,
        onDraft: noop,
        onRun: noop,
        onOpenRunning: noop,
        onRetryModels: noop,
      }),
    );
    expect(seen(html)).toContain("Enter a prompt and choose a model.");
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*disabled/);
  });
});

describe("numbers", () => {
  it("takes medians of finished runs only", () => {
    const of = batch(["m0"], 4, [
      run(0, 1, { answerTps: 10 }),
      run(0, 2, { answerTps: 30 }),
      failedRun(0, 3),
      run(0, 4, { status: "stopped", answerTps: 1000 }),
    ]);
    const summary = summarize(of, 0, of.request.models[0] ?? { provider: "", model: "", thinking: "" });
    expect(summary).toMatchObject({ finished: 2, failed: 1 });
    expect(summary.numbers.answerTps).toBe(20);
    expect(summary.numbers.overallTps).toBe(90);
  });

  it("shows a failed run's error and none of its numbers", () => {
    const rows = rowsOf(table(batch(["m0"], 1, [failedRun(0, 1)])));
    const one = rows.at(-1) ?? "";
    expect(one).toContain("over the limit");
    expect(one).not.toMatch(/\|0(\.0+)?\|/);
    expect(rows.at(-2)).toContain(ourText("en", "bench.allFailed"));
  });

  it("says why each empty number is empty", () => {
    const empty = {
      answerTps: null,
      basis: null,
      overallTps: null,
      charsPerSecond: null,
      firstToken: null,
      firstAnswer: null,
      total: null,
      tokens: { input: null, output: null, reasoning: null, cacheRead: null, cacheWrite: null },
    } as const;
    for (const reason of [
      "usage_not_reported",
      "too_few_text_pieces",
      "span_too_short",
      "output_not_above_reasoning",
    ] as const) {
      const one = rowsOf(table(batch(["m0"], 1, [run(0, 1, { ...empty, answerTpsReason: reason })]))).at(-1) ?? "";
      expect(one).toContain(ourText("en", `bench.why.${reason}`));
      expect(one.split(ourText("en", "bench.notReported")).length - 1).toBe(8);
      expect(one).not.toMatch(/\|0(\.0+)?\|/);
    }
  });

  it("shows the chosen level and no 'You chose' line when the sent level is unknown", () => {
    const of = batch(["m0"], 1, [run(0, 1, { thinkingSent: null })]);
    of.request.models = [{ provider: "north", model: "m0", thinking: "high" }];
    const html = seen(table(of));
    expect(html).toContain("High");
    expect(html).not.toContain("You chose");
  });

  it("sorts models with their runs and leaves an empty value last both ways", () => {
    const of = batch(["slow", "none", "fast"], 1, [
      run(0, 1, { answerTps: 10 }),
      failedRun(1, 1),
      run(2, 1, { answerTps: 50 }),
    ]);
    const summaries = of.request.models.map((ref, index) => summarize(of, index, ref));
    const first = pressSort(null, "answerTps");
    const order = (sort: typeof first) => sortSummaries(summaries, sort).map((each) => each.ref.model);
    expect(order(first)).toEqual(["fast", "slow", "none"]);
    expect(order(pressSort(first, "answerTps"))).toEqual(["slow", "fast", "none"]);
    for (const summary of sortSummaries(summaries, first)) {
      expect(summary.runs.every((each) => each.modelIndex === summary.index)).toBe(true);
    }
  });
});

describe("states", () => {
  it("a Run answered 409 is a refusal that keeps its status", async () => {
    const { deps } = recorder(409, { error: "a batch is running" });
    const refused = await startBatch(deps, { prompt: "why", models: [], repeats: 1 }).catch((error) => error);
    expect(refused).toBeInstanceOf(BenchRefusal);
    expect(refused.status).toBe(409);
    expect(problemOf(new BenchRefusal("no such batch", 404))).toEqual({ kind: "gone" });
  });

  it("the busy refusal offers to open the running batch", () => {
    const html = renderToString(() =>
      createComponent(BenchForm, {
        locale: "en",
        draft: EMPTY_DRAFT,
        offered: null,
        sending: false,
        refusal: { kind: "busy" },
        onDraft: noop,
        onRun: noop,
        onOpenRunning: noop,
        onRetryModels: noop,
      }),
    );
    expect(seen(html)).toContain("Not started: another batch is running.");
    expect(seen(html)).toContain(ourText("en", "bench.openIt"));
  });

  it("a batch cut off by a restart says recorded, never 'not sent'", () => {
    const of = batch(["m0"], 7, [run(0, 1), run(0, 2)], { status: "stopped", endedAt: null });
    const html = seen(
      renderToString(() =>
        createComponent(BatchView, {
          locale: "en",
          batch: of,
          stopFailed: null,
          onStop: noop,
          onAgain: noop,
          onDelete: noop,
        }),
      ),
    );
    expect(html).toContain("Cut off: 2 of 7 requests are recorded.");
    expect(html).toContain("not recorded");
    expect(html).not.toContain("not sent");
  });

  it("reads once a second while running and stops when the batch has ended", async () => {
    vi.useFakeTimers();
    const states = ["running", "running", "finished"] as const;
    let reads = 0;
    const read = async () => batch(["m0"], 1, [], { status: states[reads++] ?? "finished" });
    watchBatch(read, noop, noop);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reads).toBe(3);
  });
});
