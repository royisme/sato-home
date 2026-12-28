// Proves the seam of k-provall-1: every block of pi's models.json the gateway can call becomes a pi-ai provider that follows the file and sends each request with one registration's address and key, the catalog lists the blocks per layer, a broken file changes nothing while a dropped block or model leaves the registry, a model registers only at an http(s) address and the old conversation's view runs a missing pair on the default, a pick is a (provider, model) pair, and no key reaches a stage line.
import { expect, test } from "bun:test";
import type { Api, Model, ProviderStreams } from "@earendil-works/pi-ai";
import { lazyStream } from "@earendil-works/pi-ai/api/lazy";
import { createModels, type MutableModels } from "@earendil-works/pi-ai/models";
import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { persisted } from "../config";
import { DISTRIBUTION } from "../config/distribution";
import { saveConfig } from "../config/store";
import { createProviderModels, parsePiModels, PI_GATEWAY_APIS, type GatewayApi } from "../config/provider-models";
import { configureModels } from "./configure-models";
import { createPiFile, createPiRegistry, followPiFile, MAX_REPLY_TOKENS, withFallbackModel, type PiApis, type PiFs } from "./pi-providers";

/** Fixture keys, built by concatenation (T10); none may reach a stage line, an error or a thrown message. */
const KEY = {
  magpie: "fixture-" + "magpie-key-1",
  local: "fixture-" + "local-key-1",
  next: "fixture-" + "next-key-1",
  opencode: "fixture-" + "opencode-key-1",
  alpha: "fixture-" + "alpha-key-1",
  beta: "fixture-" + "beta-key-1",
  minimax: "fixture-" + "minimax-key-1",
  hdr: "fixture-" + "hdr-key-1",
  google: "fixture-" + "google-key-1",
  broken: "fixture-" + "broken-key-1",
  fresh: "fixture-" + "fresh-key-1",
};

/** The eight blocks of the item's tests (item 8). */
const BLOCKS: Record<string, unknown> = {
  magpie: { api: "openai-completions", baseUrl: "http://127.0.0.1:18080/v1", apiKey: KEY.magpie, models: [
    { id: "group/text", contextWindow: 131072, maxTokens: 32768 },
    { id: "codex/vision", reasoning: true, input: ["text", "image"], contextWindow: 384000, maxTokens: 524288 },
  ] },
  local: { api: "openai-completions", baseUrl: "http://127.0.0.1:11434/v1", apiKey: KEY.local, models: [{ id: "llama-local", contextWindow: 32768, maxTokens: 4096 }] },
  "minimax-cn": { api: "anthropic-messages", baseUrl: "https://api.minimaxi.com/anthropic", apiKey: KEY.minimax, models: [
    { id: "MiniMax-M3.1-Flash", reasoning: true, input: ["text", "image"], contextWindow: 1000000, maxTokens: 524288,
      cost: { input: 0.15, output: 0.6, cacheRead: 0.015, cacheWrite: 0 } },
  ] },
  nokey: { api: "openai-completions", baseUrl: "http://127.0.0.1:9003/v1", models: [{ id: "nokey-model" }] },
  envkey: { api: "openai-completions", baseUrl: "http://127.0.0.1:9001/v1", apiKey: "$X_FIXTURE_KEY", models: [{ id: "env-model" }] },
  hdr: { api: "openai-completions", baseUrl: "http://127.0.0.1:9002/v1", apiKey: KEY.hdr, headers: { "x-fixture": "fixture-header-value" }, models: [{ id: "hdr-model" }] },
  google: { api: "google-generative-ai", apiKey: KEY.google, models: [{ id: "gemini-fixture" }] },
  anthropic: { models: [{ id: "claude-fixture", contextWindow: 200000, maxTokens: 64000 }] },
};

/**
 * `pi --list-models` for BLOCKS, taken verbatim from pi itself (`PI_CODING_AGENT_DIR` on a temporary directory
 * holding the same file with the same keys, `PI_OFFLINE=1`, no other environment). pi lists no row for `nokey`
 * (pi refuses a block with no key), `envkey` (its variable is unset) or `anthropic` (no login).
 */
const PI_ROWS = `provider    model                               context  max-out  thinking  images
google      deep-research-max-preview-04-2026   1.0M     65.5K    yes       yes
google      deep-research-preview-04-2026       1.0M     65.5K    yes       yes
google      gemini-2.5-flash                    1.0M     65.5K    yes       yes
google      gemini-2.5-flash-lite               1.0M     65.5K    yes       yes
google      gemini-2.5-pro                      1.0M     65.5K    yes       yes
google      gemini-3-flash-preview              1.0M     65.5K    yes       yes
google      gemini-3.1-flash-lite               1.0M     65.5K    yes       yes
google      gemini-3.1-pro-preview              1.0M     65.5K    yes       yes
google      gemini-3.1-pro-preview-customtools  1.0M     65.5K    yes       yes
google      gemini-3.5-flash                    1.0M     65.5K    yes       yes
google      gemini-3.5-flash-lite               1.0M     65.5K    yes       yes
google      gemini-3.6-flash                    1.0M     65.5K    yes       yes
google      gemini-3.7-flash                    1.0M     65.5K    yes       yes
google      gemini-3.8-flash                    1.0M     65.5K    yes       yes
google      gemini-4-argon                      1.0M     32.8K    yes       yes
google      gemini-4-carbon                     1.0M     32.8K    yes       yes
google      gemini-4-hydrogen                   1.0M     65.5K    yes       yes
google      gemini-4-neon                       1.0M     65.5K    yes       yes
google      gemini-fixture                      128K     16.4K    no        no
google      gemini-flash-latest                 1.0M     65.5K    yes       yes
google      gemini-flash-lite-latest            1.0M     65.5K    yes       yes
google      gemini-pro-latest                   1.0M     65.5K    yes       yes
google      gemini-robotics-er-2-preview        131.1K   65.5K    yes       yes
google      gemma-4-26b-a4b-it                  262.1K   32.8K    yes       yes
google      gemma-4-31b-it                      262.1K   32.8K    yes       yes
hdr         hdr-model                           128K     16.4K    no        no
local       llama-local                         32.8K    4.1K     no        no
magpie      codex/vision                        384K     524.3K   yes       yes
magpie      group/text                          131.1K   32.8K    no        no
minimax-cn  MiniMax-M2.7                        204.8K   131.1K   yes       no
minimax-cn  MiniMax-M2.7-highspeed              204.8K   131.1K   yes       no
minimax-cn  MiniMax-M3                          1M       524.3K   yes       yes
minimax-cn  MiniMax-M3.1-Flash                  1M       524.3K   yes       yes`;

const noGoogle: typeof fetch = Object.assign(async () => Response.json({ models: [] }), { preconnect: fetch.preconnect });

/** One request that reached a fake API module: which module, and the model's address and the key it was sent with. */
type Sent = { api: GatewayApi; id: string; baseUrl: string; key: string | undefined };
/** Fake API modules: each records what reached it and sends nothing. */
function fakeApis(sent: Sent[]): PiApis {
  const module = (api: GatewayApi) => (): ProviderStreams => {
    const record = (model: Model<Api>, key: string | undefined) => {
      sent.push({ api, id: model.id, baseUrl: model.baseUrl, key });
      return lazyStream(model, async () => { throw new Error("fake api: nothing sent"); });
    };
    return { stream: (model, _context, options) => record(model, options?.apiKey), streamSimple: (model, _context, options) => record(model, options?.apiKey) };
  };
  return Object.fromEntries(PI_GATEWAY_APIS.map((api) => [api, module(api)])) as Record<GatewayApi, () => ProviderStreams>;
}

/** A stream of `model` through the registry, to its end. */
const send = (models: MutableModels, model: Model<Api>) => models.streamSimple(model, { messages: [] }).result();

function rig(providers: Record<string, unknown> = BLOCKS, cache?: object) {
  const dir = mkdtempSync(join(tmpdir(), "homeagent-piprov-"));
  const path = join(dir, "models.json");
  let tick = 0;
  const rewrite = (text: string) => {
    writeFileSync(path, text);
    // A distinct mtime for each rewrite, so the memo sees it even at the same size.
    const at = new Date(Date.UTC(2026, 0, 1, 0, 0, ++tick));
    utimesSync(path, at, at);
  };
  rewrite(JSON.stringify({ providers }));
  const counts = { stat: 0, read: 0 };
  const fs: PiFs = {
    statSync: (file) => { counts.stat++; return statSync(file); },
    readFileSync: (file, encoding) => { counts.read++; return readFileSync(file, encoding); },
  };
  const file = createPiFile({ path, fs });
  if (cache !== undefined) writeFileSync(join(dir, "models-pi.json"), JSON.stringify(cache));
  const catalog = createProviderModels({ googleKey: "t", cacheDir: dir, piFile: file, listPi: async () => PI_ROWS, fetch: noGoogle });
  const models = createModels();
  const deleted: string[] = [];
  const remove = models.deleteProvider.bind(models);
  models.deleteProvider = (id) => { deleted.push(id); remove(id); };
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  const onStage = (stage: string, fields?: Record<string, unknown>) => { stages.push({ stage, ...(fields === undefined ? {} : { fields }) }); };
  const sent: Sent[] = [];
  const sync = createPiRegistry({ models, file, rows: () => catalog.list("t"), onStage, apis: fakeApis(sent) });
  return { dir, path, rewrite, counts, file, catalog, models, deleted, stages, onStage, sent, sync,
    close: () => rmSync(dir, { recursive: true, force: true }) };
}

const ids = (models: MutableModels, provider: string) => models.getModels(provider).map((model) => model.id).sort();
const canned = (provider: string) => parsePiModels(PI_ROWS).filter((row) => row.provider === provider).map((row) => row.id).sort();
const expectNoKey = (value: unknown) => {
  const text = JSON.stringify(value);
  for (const key of Object.values(KEY)) expect(text).not.toContain(key);
};

test("a: the three callable blocks are registered and the five others are skipped with their reasons", async () => {
  const t = rig();
  try {
    await t.catalog.refresh();
    t.sync();
    expect(t.stages.filter((s) => s.stage === "provider_registered").map((s) => s.fields?.name)).toEqual(["magpie", "local", "minimax-cn"]);
    expect(t.stages.filter((s) => s.stage === "provider_skipped").map((s) => s.fields)).toEqual([
      { name: "nokey", reason: "no key" },
      { name: "envkey", reason: "key is a variable" },
      { name: "hdr", reason: "headers" },
      { name: "google", reason: "name google" },
      { name: "anthropic", reason: "key from pi's login" },
    ]);
    expect(t.models.getProviders().map((provider) => provider.id).sort()).toEqual(["local", "magpie", "minimax-cn"]);
    expectNoKey(t.stages);
  } finally { t.close(); }
});

test("b: each registered block holds the models pi lists for it, with the block's fields and the reply cap", async () => {
  const t = rig();
  try {
    await t.catalog.refresh();
    t.sync();
    expect(ids(t.models, "magpie")).toEqual(canned("magpie"));
    expect(ids(t.models, "minimax-cn")).toEqual(canned("minimax-cn"));
    expect(ids(t.models, "local")).toEqual(canned("local"));
    expect(t.models.getModel("minimax-cn", "MiniMax-M3.1-Flash")).toMatchObject({
      api: "anthropic-messages", baseUrl: "https://api.minimaxi.com/anthropic", reasoning: true, input: ["text", "image"],
      contextWindow: 1000000, maxTokens: MAX_REPLY_TOKENS, cost: { input: 0.15, output: 0.6 },
    });
    // A built-in model the block does not name takes the block's address (pi's reading).
    expect(t.models.getModel("minimax-cn", "MiniMax-M3")?.baseUrl).toBe("https://api.minimaxi.com/anthropic");
    expect(t.models.getModel("magpie", "codex/vision")).toMatchObject({ maxTokens: MAX_REPLY_TOKENS, cost: { input: 0, output: 0 } });
    expect(t.models.getModel("local", "llama-local")?.maxTokens).toBe(4096);
  } finally { t.close(); }
});

test("c: the controller and vision layers list the callable blocks, the task layer every block", async () => {
  const t = rig();
  try {
    await t.catalog.refresh();
    const providers = (layer: "c" | "t" | "vision") => [...new Set(t.catalog.list(layer).map((model) => model.provider))].sort();
    expect(providers("c")).toEqual(["google", "local", "magpie", "minimax-cn"]);
    expect(providers("t")).toEqual(["anthropic", "envkey", "google", "hdr", "local", "magpie", "minimax-cn", "nokey"]);
    expect(providers("vision")).toEqual(["magpie", "minimax-cn"]);
    expect(t.catalog.list("c").filter((model) => model.provider === "minimax-cn").map((model) => model.id).sort()).toEqual(canned("minimax-cn"));
    expect(t.catalog.list("vision").map((model) => model.id).sort()).toEqual(["MiniMax-M3", "MiniMax-M3.1-Flash", "codex/vision"]);
    const price = (provider: string, id: string) => t.catalog.list("c").find((model) => model.provider === provider && model.id === id);
    expect(price("minimax-cn", "MiniMax-M3.1-Flash")).toMatchObject({ inputPerMTok: 0.15, outputPerMTok: 0.6 });
    // A subscription route is free only in a build that has one (k-public-seam-1).
    expect(price("magpie", "group/text")).toMatchObject(DISTRIBUTION.isSubscriptionProvider("magpie")
      ? { inputPerMTok: 0, priceSource: "free" } : { priceSource: "provider" });
    expect(price("local", "llama-local")?.priceSource).toBe("provider");
    expect(price("local", "llama-local")?.inputPerMTok).toBeUndefined();
    expect(t.catalog.get("minimax-cn", "MiniMax-M3")?.id).toBe("MiniMax-M3");
    expect(t.catalog.source("t")).toBe("live");
    expect(JSON.parse(readFileSync(join(t.dir, "models-pi.json"), "utf8")).models.some((model: { provider: string }) => model.provider === "minimax-cn")).toBe(true);
  } finally { t.close(); }
});

test("c: a list right after a change of the file shows a model added and not one removed, with no refresh", async () => {
  const t = rig();
  try {
    await t.catalog.refresh();
    const minimax = BLOCKS["minimax-cn"] as { models: object[] };
    const magpie = BLOCKS.magpie as { models: { id: string }[] };
    t.rewrite(JSON.stringify({ providers: { ...BLOCKS,
      "minimax-cn": { ...minimax, models: [...minimax.models, { id: "MiniMax-Added" }] },
      magpie: { ...magpie, models: magpie.models.filter((model) => model.id !== "codex/vision") } } }));
    const listed = t.catalog.list("c").map((model) => `${model.provider}/${model.id}`);
    expect(listed).toContain("minimax-cn/MiniMax-Added");
    expect(listed).not.toContain("magpie/codex/vision");
    expect(listed).toContain("magpie/group/text");
  } finally { t.close(); }
});

test("d: a block gained and one lost reach the registry at the next sync; an unchanged file costs one stat", async () => {
  const t = rig();
  try {
    t.sync();
    const { local: _local, ...rest } = BLOCKS;
    t.rewrite(JSON.stringify({ providers: { ...rest, fresh: { api: "openai-responses", baseUrl: "http://127.0.0.1:9003/v1", apiKey: KEY.fresh, models: [{ id: "fresh-model" }] } } }));
    t.sync();
    expect(t.models.getModel("fresh", "fresh-model")?.api).toBe("openai-responses");
    expect(t.models.getProvider("local")).toBeUndefined();
    expect(t.deleted).toEqual(["local"]);
    const before = { ...t.counts };
    t.sync();
    expect(t.counts).toEqual({ stat: before.stat + 1, read: before.read });
    expectNoKey(t.stages);
  } finally { t.close(); }
});

test("e: no stage line or thrown message holds a key, across good, broken, dropped and changed files", async () => {
  const t = rig();
  const thrown: string[] = [];
  try {
    const step = (text: string) => {
      t.rewrite(text);
      try { t.sync(); } catch (error) { thrown.push(String(error)); }
    };
    await t.catalog.refresh();
    t.sync();
    step(`{"providers": {"magpie": {"apiKey": "${KEY.broken}",`);
    step(JSON.stringify({ providers: { hdr: BLOCKS.hdr, google: BLOCKS.google } }));
    step(JSON.stringify({ providers: BLOCKS }));
    expect(t.stages.length).toBeGreaterThan(10);
    expectNoKey([t.stages, thrown, t.catalog.list("c"), t.catalog.list("t")]);
  } finally { t.close(); }
});

test("f: a broken file changes nothing in the registry and names only a fixed reason", async () => {
  const t = rig();
  try {
    t.sync();
    const cases = [
      [`{"providers": {"magpie": {"apiKey": "${KEY.broken}",`, "invalid json"],
      ["", "invalid json"],
      ["{}", "no providers"],
    ] as const;
    for (const [text, reason] of cases) {
      t.stages.length = 0;
      t.rewrite(text);
      t.sync();
      expect(t.models.getModel("magpie", "group/text")).toBeDefined();
      expect(t.deleted).toEqual([]);
      expect(t.stages).toEqual([{ stage: "provider_file_invalid", fields: { reason } }]);
      expect(t.catalog.list("c").some((model) => model.provider === "magpie")).toBe(true);
      expectNoKey(t.stages);
    }
  } finally { t.close(); }
});

test("g: the file drops the model the controller uses, then its block: both leave the registry", async () => {
  const t = rig();
  const original = persisted.controller.llm;
  try {
    saveConfig({ controller: { llm: { ...original, provider: "magpie", model: "group/text" } } });
    const wiring = await configureModels(t.models, "t", { catalog: t.catalog, piFile: t.file, onStage: t.onStage });
    expect(t.models.getModel("magpie", "group/text")).toBeDefined();
    const magpie = BLOCKS.magpie as { models: { id: string }[] };
    t.rewrite(JSON.stringify({ providers: { ...BLOCKS, magpie: { ...magpie, models: magpie.models.filter((model) => model.id !== "group/text") } } }));
    wiring.sync();
    expect(t.models.getModel("magpie", "group/text")).toBeUndefined();
    expect(t.models.getModel("magpie", "codex/vision")).toBeDefined();
    const { magpie: _magpie, local: _local, ...rest } = BLOCKS;
    t.rewrite(JSON.stringify({ providers: rest }));
    wiring.sync();
    expect(t.models.getModel("magpie", "codex/vision")).toBeUndefined();
    expect([...t.deleted].sort()).toEqual(["local", "magpie"]);
    expect(t.stages.some((one) => one.stage === "provider_kept" || one.stage === "provider_dropped")).toBe(false);
    expectNoKey(t.stages);
  } finally {
    saveConfig({ controller: { llm: original } });
    t.close();
  }
});

test("h: the wrapped registry's next getModel alone sees a changed baseUrl, even after the catalog read the file first", async () => {
  const t = rig();
  try {
    const wiring = await configureModels(t.models, "t", { catalog: t.catalog, piFile: t.file, onStage: t.onStage });
    const models = followPiFile(t.models, wiring.sync);
    expect(models.getModel("magpie", "group/text")?.baseUrl).toBe("http://127.0.0.1:18080/v1");
    t.rewrite(JSON.stringify({ providers: { ...BLOCKS, magpie: { ...(BLOCKS.magpie as object), baseUrl: "http://127.0.0.1:3999/v1" } } }));
    expect(t.catalog.list("c").some((model) => model.provider === "magpie")).toBe(true);
    expect(models.getModel("magpie", "group/text")?.baseUrl).toBe("http://127.0.0.1:3999/v1");
    expectNoKey(t.stages);
  } finally { t.close(); }
});

test("i: a built-in provider's block is called with the block's key, never its environment variable", async () => {
  const t = rig();
  const shell = process.env.MINIMAX_CN_API_KEY;
  process.env.MINIMAX_CN_API_KEY = "fixture-" + "environment-key";
  try {
    t.sync();
    const model = t.models.getModel("minimax-cn", "MiniMax-M3.1-Flash")!;
    expect(await t.models.getAuth(model)).toMatchObject({ auth: { apiKey: KEY.minimax }, source: "pi models.json" });
  } finally {
    if (shell === undefined) delete process.env.MINIMAX_CN_API_KEY;
    else process.env.MINIMAX_CN_API_KEY = shell;
    t.close();
  }
});

test("c: with a cache that lists an id the file dropped and lacks one it added, the lists follow the file", async () => {
  const first = rig();
  await first.catalog.refresh();
  const cache = JSON.parse(readFileSync(join(first.dir, "models-pi.json"), "utf8")) as { at: number; models: { provider: string; id: string }[] };
  first.close();
  const vision = cache.models.find((row) => row.provider === "magpie" && row.id === "codex/vision")!;
  const stale = { ...cache, models: [...cache.models.filter((row) => !(row.provider === "magpie" && row.id === "group/text")), { ...vision, id: "old/gone" }] };
  const t = rig(BLOCKS, stale);
  try {
    const listed = t.catalog.list("c").map((model) => `${model.provider}/${model.id}`);
    expect(listed).toContain("magpie/group/text");
    expect(listed).not.toContain("magpie/old/gone");
    expect(t.catalog.list("t").find((model) => model.provider === "magpie" && model.id === "group/text")?.contextTokens).toBe(131072);
  } finally { t.close(); }
});

test("j: a model taken before the file changed its block's address and key reaches the API with the new address and key", async () => {
  const t = rig();
  try {
    t.sync();
    const before = t.models.getModel("magpie", "group/text")!;
    t.rewrite(JSON.stringify({ providers: { ...BLOCKS, magpie: { ...(BLOCKS.magpie as object), baseUrl: "http://127.0.0.1:3999/v1", apiKey: KEY.next } } }));
    t.sync();
    await send(t.models, before);
    expect(t.sent).toEqual([{ api: "openai-completions", id: "group/text", baseUrl: "http://127.0.0.1:3999/v1", key: KEY.next }]);
    expect(t.sent.some((one) => one.baseUrl === before.baseUrl && one.key === KEY.next)).toBe(false);
    // An id the provider no longer holds sends nothing and fails with a fixed message.
    const refused = await send(t.models, { ...before, id: "gone/model" });
    expect(refused.errorMessage).toBe("the provider no longer holds this model");
    expect(t.sent).toHaveLength(1);
    expectNoKey([t.stages, refused]);
  } finally { t.close(); }
});

test("l: a built-in block on all four APIs keeps each model's own API; a new model takes the block's", async () => {
  const t = rig({ "opencode-go": { api: "openai-completions", apiKey: KEY.opencode, models: [{ id: "go-new" }] } });
  try {
    t.sync();
    expect(t.models.getModel("opencode-go", "gemini-4-argon")?.api).toBe("google-generative-ai");
    expect(t.models.getModel("opencode-go", "go-new")?.api).toBe("openai-completions");
    for (const id of ["gemini-4-argon", "claude-haiku-5-5", "gpt-5.6-luna", "beam-free", "go-new"]) await send(t.models, t.models.getModel("opencode-go", id)!);
    expect(t.sent.map((one) => [one.id, one.api, one.key === KEY.opencode])).toEqual([
      ["gemini-4-argon", "google-generative-ai", true], ["claude-haiku-5-5", "anthropic-messages", true],
      ["gpt-5.6-luna", "openai-responses", true], ["beam-free", "openai-completions", true], ["go-new", "openai-completions", true],
    ]);
    expect(t.models.getModel("opencode-go", "go-new")?.baseUrl).toBe("https://opencode.ai/inference/go/openai/v1");
  } finally { t.close(); }
});

test("m: with one id in two blocks, a pick of the second block's model switches to that provider", async () => {
  const shared = (key: string, port: number, input: number, output: number) => ({ api: "openai-completions", baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: key,
    models: [{ id: "shared", cost: { input, output, cacheRead: 0, cacheWrite: 0 } }] });
  const t = rig({ alpha: shared(KEY.alpha, 9101, 1, 2), beta: shared(KEY.beta, 9102, 3, 4) });
  const original = persisted.controller.llm;
  try {
    const wiring = await configureModels(t.models, "t", { catalog: t.catalog, piFile: t.file, onStage: t.onStage });
    let busy = false;
    wiring.choice.attachController({ apply: async () => {}, busy: () => busy });
    expect(await wiring.choice.pickCatalogModel("c", "beta", "shared")).toBe("switched");
    expect(wiring.choice.controller()).toMatchObject({ provider: "beta", model: "shared" });
    expect(await wiring.choice.pickCatalogModel("c", "alpha", "shared")).toBe("switched");
    busy = true;
    expect(await wiring.choice.pickCatalogModel("c", "beta", "shared")).toBe("pending");
    busy = false;
    await wiring.choice.settle();
    expect(wiring.choice.controller()).toMatchObject({ provider: "beta", model: "shared" });
  } finally {
    saveConfig({ controller: { llm: original } });
    t.close();
  }
});

test("n: a BOM, a comment and a trailing comma read as pi reads them; a key holding ${X} is a variable", async () => {
  const magpie = { ...(BLOCKS.magpie as object), models: [{ id: "group/text" }] };
  const body = JSON.stringify({ magpie, sk: { api: "openai-completions", baseUrl: "http://127.0.0.1:9004/v1", apiKey: "sk-${X}", models: [{ id: "sk-model" }] } });
  const t = rig();
  try {
    t.rewrite(`\uFEFF{\n  // pi reads comments\n  "providers": ${body.slice(0, -1)},},\n}\n`);
    t.sync();
    expect(t.models.getModel("magpie", "group/text")?.baseUrl).toBe("http://127.0.0.1:18080/v1");
    expect(t.stages).toContainEqual({ stage: "provider_skipped", fields: { name: "sk", reason: "key is a variable" } });
    expect(t.stages.some((line) => line.stage === "provider_file_invalid")).toBe(false);
  } finally { t.close(); }
});

test("o: a saved pair the file lacks at start falls back to the pinned default", async () => {
  const u = rig();
  const original = persisted.controller.llm;
  try {
    saveConfig({ controller: { llm: { ...original, provider: "magpie", model: "not/in-file" } } });
    const wiring = await configureModels(u.models, "t", { catalog: u.catalog, piFile: u.file, onStage: u.onStage });
    expect(u.stages).toContainEqual({ stage: "controller_provider_missing", fields: { provider: "magpie" } });
    expect(wiring.choice.controller().provider).toBe("google");
  } finally {
    saveConfig({ controller: { llm: original } });
    u.close();
  }
});

test("q: an azure block with a key and a baseUrl is skipped as address resolved by pi, a custom block with no address as no address, and neither is sent to", async () => {
  const t = rig({
    azure: { baseUrl: "https://example-resource.openai.azure.com/openai/v1", apiKey: KEY.alpha },
    noaddr: { api: "openai-completions", apiKey: KEY.beta, models: [{ id: "m1" }] },
  });
  try {
    t.sync();
    expect(t.stages.filter((s) => s.stage === "provider_skipped").map((s) => s.fields)).toEqual([
      { name: "azure", reason: "address resolved by pi" },
      { name: "noaddr", reason: "no address" },
    ]);
    expect(t.models.getProviders().map((provider) => provider.id)).toEqual([]);
    expect(t.catalog.list("c").some((model) => model.provider === "azure" || model.provider === "noaddr")).toBe(false);
    expect(t.sent).toEqual([]);
    expectNoKey(t.stages);
  } finally { t.close(); }
});

test("k: the old conversation's view gives the default's model on a miss, one stage line per missing pair until it resolves, the pair's own model on a hit, and known still sees the miss", async () => {
  const t = rig();
  try {
    t.sync();
    const fallback = { provider: "magpie", model: "codex/vision" };
    const view = withFallbackModel(t.models, fallback, t.onStage);
    const missing = () => t.stages.filter((one) => one.stage === "controller_model_missing");
    const own = t.models.getModel("magpie", "group/text");
    expect(own).toBeDefined();
    expect(view.getModel("magpie", "group/text")).toBe(own);
    const standIn = t.models.getModel(fallback.provider, fallback.model);
    expect(view.getModel("gone", "x")).toBe(standIn);
    expect(view.getModel("gone", "x")).toBe(standIn);
    expect(missing()).toEqual([{ stage: "controller_model_missing", fields: { mind: "brain", provider: "gone", model: "x" } }]);
    // known keeps the plain registry.
    expect(t.models.getModel("gone", "x")).toBeUndefined();
    expect(view.getProviders().map((provider) => provider.id)).toEqual(t.models.getProviders().map((provider) => provider.id));
    // The file drops the pair, gives it back, then drops it again: one line for each time it goes missing.
    const magpie = BLOCKS.magpie as { models: { id: string }[] };
    const without = { ...BLOCKS, magpie: { ...magpie, models: magpie.models.filter((model) => model.id !== "group/text") } };
    t.rewrite(JSON.stringify({ providers: without }));
    t.sync();
    expect(view.getModel("magpie", "group/text")?.id).toBe("codex/vision");
    expect(view.getModel("magpie", "group/text")?.id).toBe("codex/vision");
    t.rewrite(JSON.stringify({ providers: BLOCKS }));
    t.sync();
    expect(view.getModel("magpie", "group/text")?.id).toBe("group/text");
    t.rewrite(JSON.stringify({ providers: without }));
    t.sync();
    expect(view.getModel("magpie", "group/text")?.id).toBe("codex/vision");
    expect(missing().map((one) => one.fields?.model)).toEqual(["x", "group/text", "group/text"]);
    expectNoKey(t.stages);
  } finally { t.close(); }
});

test("q: a file-given address in any letter case, or with a literal { in its path, is registered and sent to as written", async () => {
  const t = rig({
    upper: { api: "openai-completions", baseUrl: "HTTPS://proxy.example/v1", apiKey: KEY.alpha, models: [{ id: "m1" }] },
    brace: { api: "openai-completions", baseUrl: "http://127.0.0.1:9106/v1/{static}", apiKey: KEY.beta, models: [{ id: "m2" }] },
  });
  try {
    t.sync();
    expect(t.stages.filter((s) => s.stage === "provider_registered").map((s) => s.fields?.name)).toEqual(["upper", "brace"]);
    expect(t.catalog.list("c").filter((model) => model.provider !== "google").map((model) => `${model.provider}/${model.id}`)).toEqual(["upper/m1", "brace/m2"]);
    await send(t.models, t.models.getModel("upper", "m1")!);
    await send(t.models, t.models.getModel("brace", "m2")!);
    expect(t.sent).toEqual([
      { api: "openai-completions", id: "m1", baseUrl: "HTTPS://proxy.example/v1", key: KEY.alpha },
      { api: "openai-completions", id: "m2", baseUrl: "http://127.0.0.1:9106/v1/{static}", key: KEY.beta },
    ]);
    expectNoKey(t.stages);
  } finally { t.close(); }
});
