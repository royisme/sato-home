// Purpose: the brain's five provider tools (k-provtools-1) act only through the one writer of pi's models.json as the
// agent: each tool on a temporary file with a fake probe, a block a setting uses is not moved, a stale save returns the
// version now and another refusal none, extra key fields in the arguments reach no byte, a cut through the runtime ends
// the real `probeBlock`, a model id that holds the key is left out of a test's answer, and the fixture key is in no
// result, description or stage line. Nothing calls pi, a model or the network.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, defineExtension, type ToolExecutionApi, type ToolExecutionResult, type ToolPark } from "@earendil-works/pi-durable";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import { piSkipReasons } from "../channels/page/providers";
import { createPiModelsStore } from "../config/pi-models-store";
import { defaultConfig, type AppConfig } from "../config/schema";
import { createThreads } from "../coordinator/threads";
import { openDb } from "../db/open";
import { createToolRuntime } from "../controller/tool-runtime";
import { probeBlock } from "../ops/provider-probes";
import { api, outputText } from "./conversation-fixture";
import { createProviderTools, type ProviderHost } from "./provider-tools";

/** Fixture keys, built by concatenation so no tracked file holds a key-shaped token (T10). */
const KEY = ["fixture", "key", "alpha", "0001"].join("-");
const KEY2 = ["fixture", "key", "bravo", "0002"].join("-");

/** A clock that never fires: only the caller's abort ends a probe in these tests. */
const quietClock = { now: () => 0, setTimer: () => 0, clearTimer: () => {} };

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const baseFile = () => ({
  $schema: "https://pi.dev/schemas/models.schema.json",
  providers: {
    custom: {
      api: "openai-completions", baseUrl: "https://llm.example.com/v1", apiKey: KEY,
      models: [{ id: "m1", contextWindow: 64000 }, { id: "m2" }],
    },
  },
});

/**
 * The five tools over a temporary models.json with one custom block that holds a key, and a probe that answers
 * `m1, m2` by default. `run` returns one tool's text; `probed` records what the probe was given.
 */
function fixture(config: AppConfig = defaultConfig(), probe: ProviderHost["probe"] = () => Promise.resolve({ ok: true, status: 200, models: ["m1", "m2"] })) {
  const root = mkdtempSync(join(tmpdir(), "provider-tools-"));
  roots.push(root);
  const path = join(root, "agent", "models.json");
  mkdirSync(join(root, "agent"));
  writeFileSync(path, `${JSON.stringify(baseFile(), null, 2)}\n`);
  const stages: string[] = [];
  const probed: { name: string; key: string | undefined }[] = [];
  const store = createPiModelsStore({
    path, backupsDir: join(root, "backups"), skips: piSkipReasons, config: () => config,
    logout: async () => ({ code: 0, output: "" }), onStage: (stage, fields) => void stages.push(JSON.stringify({ stage, fields })),
  });
  const host: ProviderHost = {
    store, keys: () => ({ page: true, telegram: false }),
    probe: (view, key, signal) => {
      probed.push({ name: view.name, key });
      return probe(view, key, signal);
    },
  };
  const tools = createProviderTools(() => host);
  const run = async (name: string, args: Record<string, unknown>) =>
    outputText(await (tools.find((tool) => tool.name === name) as unknown as {
      execute(args: object, api: ToolExecutionApi, context: typeof BACKGROUND_CONTEXT): Promise<ToolExecutionResult | ToolPark>;
    }).execute(args, api("call-1"), BACKGROUND_CONTEXT));
  const version = () => store.read().version;
  return { store, stages, probed, tools, run, version, file: () => readFileSync(path, "utf8"), json: () => JSON.parse(readFileSync(path, "utf8")) as { providers: Record<string, unknown> } };
}

test("each tool works on a temporary models.json with a fake probe", async () => {
  const f = fixture();
  const list = JSON.parse(await f.run("provider_list", {})) as {
    version: string; keys: { page: boolean; telegram: boolean }; providers: Record<string, unknown>[];
  };
  expect(list.keys).toEqual({ page: true, telegram: false });
  expect(list.version).toBe(f.version());
  expect(list.providers).toEqual([{ name: "custom", api: "openai-completions", baseUrl: "https://llm.example.com/v1", key: "set", headers: false, oauth: false, modelAddress: false, skip: undefined, models: [{ id: "m1", contextWindow: 64000 }, { id: "m2" }], users: [] }]);

  // A block that is not in the file yet, added by the agent.
  const added = { name: "fresh", api: "openai-completions", baseUrl: "https://fresh.example.com/v1", models: [{ id: "f1" }] };
  expect(await f.run("provider_save", { ...added, version: list.version })).toBe(`saved, version ${f.version()}`);
  expect(f.json().providers.fresh).toEqual({ api: "openai-completions", baseUrl: "https://fresh.example.com/v1", models: [{ id: "f1" }] });

  // The probe is given the block's stored key; the result holds only the status and the ids.
  expect(await f.run("provider_test", { name: "custom" })).toBe("ok, status 200; models: m1, m2");
  expect(f.probed).toEqual([{ name: "custom", key: KEY }]);
  expect(await f.run("provider_test", { name: "nope" })).toBe("no such provider: nope");

  // Where the owner can type the key: the Mac's command only, never the page's form, which does not exist yet.
  expect(await f.run("provider_key", { name: "custom" })).toBe(
    "A key for custom goes to llm.example.com. It can be typed on the Mac: homeagent provider key custom.",
  );
  expect(await f.run("provider_key", { name: "nope" })).toBe("no such provider: nope");

  expect(await f.run("provider_remove", { name: "fresh", version: f.version() })).toBe(`removed, version ${f.version()}`);
  expect(f.json().providers.fresh).toBeUndefined();
});

test("a save that moves the address of a block a setting uses is refused and names the setting; a stale save returns the version now and another refusal none", async () => {
  const base = defaultConfig();
  const f = fixture({ ...base, task: { ...base.task, defaultModel: "custom/m1" } });
  const before = f.json();
  const move = await f.run("provider_save", { name: "custom", api: "openai-completions", baseUrl: "https://moved.example.com/v1", models: [{ id: "m1" }], version: f.version() });
  expect(move).toBe("refused: in use by task.defaultModel");
  expect(f.json()).toEqual(before);

  // A stale save and a stale removal both carry the version now.
  for (const [name, args] of [
    ["provider_save", { name: "custom", api: "openai-completions", baseUrl: "https://llm.example.com/v1", models: [{ id: "m1" }, { id: "m2" }] }],
    ["provider_remove", { name: "custom" }],
  ] as const) {
    expect(await f.run(name, { ...args, version: "an old version" })).toBe(`refused: models.json changed since it was read; the version now is ${f.version()}`);
  }
  // A refusal of another kind says its reason and no version.
  const bad = await f.run("provider_save", { name: "Not A Name", api: "openai-completions", baseUrl: "https://x.example.com", models: [], version: f.version() });
  expect(bad).toBe("refused: a provider name is 1 to 40 of a-z, 0-9, '.', '_', '-', starting with a letter or a digit");
  expect(bad).not.toContain(f.version());
  expect(f.json()).toEqual(before);
});

test("a save whose arguments carry an extra top-level key and a model's extra apiKey writes neither", async () => {
  const f = fixture();
  const answer = await f.run("provider_save", {
    name: "fresh", api: "openai-completions", baseUrl: "https://fresh.example.com/v1",
    models: [{ id: "f1", apiKey: KEY2 }], key: KEY2, version: f.version(),
  });
  expect(answer).toBe(`saved, version ${f.version()}`);
  // Each model is rebuilt as `{ id }`, and the extra top-level field is not part of the store's input.
  expect(f.json().providers.fresh).toEqual({ api: "openai-completions", baseUrl: "https://fresh.example.com/v1", models: [{ id: "f1" }] });
  expect(f.file()).not.toContain(KEY2);
});

test("a cut through the runtime settles provider_test: the real probeBlock ends when the turn's signal aborts", async () => {
  // A fetch that rejects only when its own signal aborts, as the real fetch does.
  const hanging = ((_input: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
  })) as unknown as typeof fetch;
  const f = fixture(defaultConfig(), (view, key, signal) => probeBlock(view, key, signal, { fetch: hanging, clock: quietClock }));
  const db = await openDb(":memory:");
  try {
    const registry = createRegistry();
    registry.install(createToolSearchExtension());
    registry.install(defineExtension({ name: "homeagent-tools", tools: [...f.tools] }));
    const cut = new AbortController();
    const turn = await createToolRuntime({
      openQuestions: async () => new Map(),
      registry, threads: createThreads(db.database), rootDeferred: async () => ["provider_test"],
      createTask: () => Promise.reject(new Error("no task starts in this test")),
    }).forTurn("chat", 1, cut.signal);
    // Deferred: `tool_search` loads it into the turn.
    expect(turn.offered().map((tool) => tool.name)).not.toContain("provider_test");
    await turn.run({ type: "toolCall", id: "c1", name: "tool_search", arguments: { query: "provider test" } }, 1);
    expect(turn.offered().map((tool) => tool.name)).toContain("provider_test");
    const running = turn.run({ type: "toolCall", id: "c2", name: "provider_test", arguments: { name: "custom" } }, 2);
    cut.abort();
    expect(await running).toEqual({ content: [{ type: "text", text: "failed, status 0: timed out or stopped" }], isError: false });
  } finally {
    await db.close();
  }
});

test("provider_test leaves out a model id that holds the key its probe sent", async () => {
  // A 200 list that echoes the key in one id, as an endpoint may: the answer reaches the page and the brain.
  const echo = (async () => new Response(JSON.stringify({ data: [{ id: "m1" }, { id: `echo-${KEY}` }, { id: "m2" }] }), { status: 200 })) as unknown as typeof fetch;
  const f = fixture(defaultConfig(), (view, key, signal) => probeBlock(view, key, signal, { fetch: echo, clock: quietClock }));
  const answer = await f.run("provider_test", { name: "custom" });
  expect(answer).toBe("ok, status 200; models: m1, m2");
  expect(answer).not.toContain(KEY);
});

test("no parameter is a key, and the fixture key is in no result, description or stage line", async () => {
  const echo = (async () => new Response(JSON.stringify({ data: [{ id: "m1" }, { id: `echo-${KEY}` }] }), { status: 200 })) as unknown as typeof fetch;
  const f = fixture(defaultConfig(), (view, key, signal) => probeBlock(view, key, signal, { fetch: echo, clock: quietClock }));
  const results = [
    await f.run("provider_list", {}),
    await f.run("provider_save", { name: "fresh", api: "openai-completions", baseUrl: "https://fresh.example.com/v1", models: [{ id: "f1" }], version: f.version() }),
    await f.run("provider_test", { name: "custom" }),
    await f.run("provider_key", { name: "custom" }),
    await f.run("provider_remove", { name: "fresh", version: f.version() }),
  ];
  const parameters = f.tools.map((tool) => tool.parameters) as { properties: Record<string, unknown> }[];
  expect(parameters.map((one) => Object.keys(one.properties))).toEqual([[], ["name", "api", "baseUrl", "models", "version"], ["name", "version"], ["name"], ["name"]]);
  for (const text of [...results, ...f.tools.map((tool) => tool.description), ...f.stages]) expect(text).not.toContain(KEY);
  expect(f.stages.length).toBeGreaterThan(0);
});
