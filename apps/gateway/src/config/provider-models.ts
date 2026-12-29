// Discovery never changes config: only an owner tap admits a model.
import { execFile } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Api, Model } from "@earendil-works/pi-ai";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { z } from "zod";
import { DISTRIBUTION } from "./distribution";
import { CONTROLLER_CHOICES, FISH_TTS_MODELS, MAGPIE_FALLBACK_MODELS, VOICE_PAIRS } from "./model-lists";
import { defaultConfig } from "./schema";
import { homeDir, writeAtomic } from "./store";

/** ElevenLabs' model list: a free GET, and it answers 401 for an invalid key. */
export const ELEVENLABS_MODELS_URL = "https://api.elevenlabs.io/v1/models";

export const ModelInfo = z.object({
  id: z.string().min(1), provider: z.string().min(1),
  contextTokens: z.number().nonnegative(), maxOutputTokens: z.number().nonnegative(),
  vision: z.boolean(), thinking: z.boolean(), toolUse: z.boolean().optional(),
  inputPerMTok: z.number().nonnegative().optional(), outputPerMTok: z.number().nonnegative().optional(),
  priceSource: z.enum(["provider", "free"]),
});
export type ModelInfo = z.infer<typeof ModelInfo>;
export const TtsModelInfo = z.object({
  id: z.string().min(1),
  provider: z.string().min(1),
  name: z.string().optional(),
});
export type TtsModelInfo = z.infer<typeof TtsModelInfo>;
export type CatalogLayer = "c" | "t" | "vision";
export type CatalogSource = "live" | "cache" | "builtin";
/** One model of a block of pi's models.json as pi reads it (`agent/pi-providers.ts`); a field the block leaves out is absent. */
export type PiBlockModel = Partial<Model<Api>> & { id: string };
/** One block of pi's models.json; `skip` is why the gateway cannot call it, absent when it can (k-provall-1). */
export type PiBlock = { name: string; skip?: string; models: readonly PiBlockModel[] };
/** One reading of pi's models.json; `blocks` is absent when the file could not be read. */
export type PiReading = { version: number; blocks?: readonly PiBlock[] };
/** pi's own context window for a block model that names none (pi `provider-composer.js`, modelFromJson). */
export const PI_DEFAULT_CONTEXT = 128000;
/** pi's own output limit for a block model that names none (pi `provider-composer.js`, modelFromJson). */
export const PI_DEFAULT_MAX_TOKENS = 16384;
/** The APIs whose pi-ai module the gateway loads (`agent/pi-providers.ts`): a model on another API serves tasks only. */
export const PI_GATEWAY_APIS = ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"] as const;
export type GatewayApi = (typeof PI_GATEWAY_APIS)[number];
export const isGatewayApi = (api: string | undefined): api is GatewayApi => PI_GATEWAY_APIS.some((one) => one === api);
/**
 * An address the gateway sends to (k-provall-1): one that `new URL()` parses with the protocol `http:` or `https:`, in
 * any case. A `{` in it is literal, as the adapter sends it; only a built-in provider's own placeholders are pi's.
 */
export const isPiAddress = (url: string | undefined): url is string => {
  if (url === undefined || !URL.canParse(url)) return false;
  const { protocol } = new URL(url);
  return protocol === "http:" || protocol === "https:";
};
export type ProviderModels = {
  refresh(): Promise<boolean>;
  list(layer: CatalogLayer): ModelInfo[];
  /** Available TTS models across voice providers (ElevenLabs discovered live when keyed, plus Fish, omnivoice and local Qwen3-TTS). */
  listTts?(): TtsModelInfo[];
  /** Where the discovered TTS list (ElevenLabs) came from; undefined when no key enables discovery. */
  ttsSource?(): CatalogSource | undefined;
  get(provider: string, id: string): ModelInfo | undefined;
  source(layer: CatalogLayer): CatalogSource;
};
type Capabilities = Partial<ModelInfo>;
type RegistryModel = Capabilities & Pick<ModelInfo, "id" | "provider">;
/** A cached model row keeps only its identity and capabilities: a price the old writer stored is
 * dropped at read and every price comes from pi's registry or the provider block. */
const cacheSchema = z.object({
  at: z.number(),
  models: z.array(ModelInfo.omit({ priceSource: true, inputPerMTok: true, outputPerMTok: true })),
});
const ttsCacheSchema = z.object({ at: z.number(), models: z.array(TtsModelInfo) });
const elevenLabsModelsSchema = z.array(z.object({
  model_id: z.string().min(1),
  name: z.string().optional(),
  can_do_text_to_speech: z.boolean().default(false),
}));
const googlePage = z.object({
  models: z.array(z.object({
    name: z.string(), supportedGenerationMethods: z.array(z.string()).default([]),
    inputTokenLimit: z.number().optional(), outputTokenLimit: z.number().optional(),
  })), nextPageToken: z.string().optional(),
});
export const CACHE_MS = 6 * 60 * 60 * 1000;
const execute = promisify(execFile);

/** This CLI exposes capabilities, but no costs; Google registry costs come from pi-ai below. */
async function listPi(): Promise<string> {
  const result = await execute("pi", ["--list-models"], { timeout: 10_000, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, NO_COLOR: "1" } });
  return result.stdout;
}

export function parsePiModels(output: string): RegistryModel[] {
  const lines = output.replace(/\u001b\[[0-9;]*m/g, "").trim().split(/\r?\n/);
  const header = lines.findIndex((line) => /^provider\s+model\s+context\s+max-out\s+thinking\s+images/.test(line.trim()));
  if (header < 0) throw new Error("model list unavailable");
  return lines.slice(header + 1).filter((line) => line.trim() !== "").map((line) => {
    const [provider, id, context, maxOut, thinking, images] = line.trim().split(/\s+/);
    if (!provider || !id || !/^(yes|no)$/.test(thinking ?? "") || !/^(yes|no)$/.test(images ?? "")) throw new Error("invalid model row");
    return { provider, id, contextTokens: tokens(context), maxOutputTokens: tokens(maxOut), thinking: thinking === "yes", vision: images === "yes" };
  });
}

function tokens(value: string | undefined): number {
  const match = /^(\d+(?:\.\d+)?)([KM]?)$/i.exec(value ?? "");
  if (!match) throw new Error("invalid model limit");
  return Math.round(Number(match[1]) * (match[2]?.toUpperCase() === "M" ? 1e6 : match[2]?.toUpperCase() === "K" ? 1e3 : 1));
}

/** Pi registry wins capabilities, provider API fills gaps. */
export function mergeModelInfo(registry: Capabilities & { id: string; provider: string }, api: Capabilities = {}): ModelInfo {
  const defined = (value: Capabilities) => Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined));
  return ModelInfo.parse({ vision: false, thinking: false, priceSource: "provider", ...defined(api), ...defined(registry),
    ...(DISTRIBUTION.isSubscriptionProvider(registry.provider) ? { inputPerMTok: 0, outputPerMTok: 0, priceSource: "free" } : {}),
  });
}

function registryModels(): RegistryModel[] {
  return googleProvider().getModels().map((model) => ({
    id: model.id, provider: "google", contextTokens: model.contextWindow, maxOutputTokens: model.maxTokens,
    vision: model.input.includes("image"), thinking: model.reasoning,
    inputPerMTok: model.cost.input, outputPerMTok: model.cost.output,
  }));
}

export function createProviderModels(deps: {
  googleKey: string;
  /** ElevenLabs key for live TTS discovery (`GET /v1/models`); absent or empty skips ElevenLabs network calls. */
  elevenLabsKey?: string;
  /** k-provall-1: the memo of pi's models.json (`agent/pi-providers.ts`); absent lists no block. */
  piFile?: { read(): PiReading };
  fetch?: typeof fetch;
  listPi?: () => Promise<string>;
  now?: () => number;
  cacheDir?: string;
}): ProviderModels {
  const request = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const dir = deps.cacheDir ?? join(homeDir(), "cache");
  const baseline = registryModels();
  const defaults = defaultConfig();
  /** The pi registry's cost for a Google id, when it carries one (a model's label comes
   * from pi or the provider block, never from a stored price). */
  const costOf = (id: string): Capabilities => {
    const row = baseline.find((model) => model.id === id);
    return row === undefined ? {} : { inputPerMTok: row.inputPerMTok, outputPerMTok: row.outputPerMTok };
  };
  const code = {
    google: CONTROLLER_CHOICES.map((choice) => mergeModelInfo({ ...baseline.find((model) => model.id === choice.model), id: choice.model, provider: choice.provider })),
    // The subscription route's cold-cache rows (k-public-seam-1): the code list of the default ids; none without a route.
    subscription: DISTRIBUTION.subscriptionPrefix === undefined ? [] : parsePiModels(MAGPIE_FALLBACK_MODELS)
      .filter((model) => DISTRIBUTION.isSubscriptionProvider(model.provider)
        && [...defaults.task.allowlist, ...defaults.roles.vision.allowlist].includes(`${DISTRIBUTION.subscriptionPrefix}${model.id}`))
      .map((model) => mergeModelInfo(model)),
  };
  const builtinTts = {
    fish: FISH_TTS_MODELS.map((id): TtsModelInfo => ({ provider: "fish", id })),
    elevenlabs: [{
      provider: "elevenlabs",
      id: VOICE_PAIRS.find((pair) => pair.tts.provider === "elevenlabs")?.tts.model ?? "eleven_flash_v2_5",
    }] satisfies TtsModelInfo[],
    omnivoice: [{ provider: "omnivoice", id: "omnivoice" }] satisfies TtsModelInfo[],
    breezeLocal: [{ provider: "breeze-local", id: "breeze-tts-2-q3-q4-offloadte" }] satisfies TtsModelInfo[],
  };
  const readCache = (name: string) => {
    try {
      return cacheSchema.parse(JSON.parse(readFileSync(join(dir, name), "utf8")));
    } catch {
      // A missing/invalid cache falls back to the code list until discovery succeeds.
      return undefined;
    }
  };
  // `pi` holds pi's list rows of every block (k-provall-1); the magpie cache of before serves until its first good write.
  const cached: Partial<Record<"google" | "pi", z.infer<typeof cacheSchema>>> = {};
  const sources: Record<"google" | "pi", CatalogSource> = { google: "builtin", pi: "builtin" };
  const googleCache = readCache("models-google.json");
  if (googleCache !== undefined && googleCache.models.every((model) => model.provider === "google")) {
    cached.google = googleCache;
    sources.google = "cache";
  }
  const piCache = readCache("models-pi.json");
  cached.pi = piCache ?? readCache("models-magpie.json");
  if (cached.pi !== undefined) sources.pi = "cache";
  // The blocks of the last good reading the catalog applied; a failed reading keeps them.
  let blocks: readonly PiBlock[] = [];
  let applied = 0;
  const current = () => {
    const reading = deps.piFile?.read();
    if (reading?.blocks !== undefined && reading.version !== applied) {
      blocks = reading.blocks;
      applied = reading.version;
    }
    return blocks;
  };
  current();
  // The reading pi's list rows belong to: a change of the file makes the next refresh read pi's list again.
  // The magpie cache of before holds no other block's rows, so the first refresh reads pi's list again.
  let listedFor = piCache === undefined ? -1 : applied;
  const hasElevenLabsKey = deps.elevenLabsKey !== undefined && deps.elevenLabsKey !== "";
  let cachedElevenLabs: z.infer<typeof ttsCacheSchema> | undefined;
  let elevenLabsSource: CatalogSource = "builtin";
  try {
    const file = ttsCacheSchema.parse(JSON.parse(readFileSync(join(dir, "models-elevenlabs.json"), "utf8")));
    if (file.models.length > 0 && file.models.every((model) => model.provider === "elevenlabs")) {
      cachedElevenLabs = file;
      elevenLabsSource = "cache";
    }
  } catch {
    // A missing/invalid cache falls back to the code list until discovery succeeds.
  }
  let refreshing: Promise<boolean> | undefined;
  const fresh = (provider: "google" | "pi") => cached[provider] !== undefined && now() - cached[provider]!.at < CACHE_MS
    && (provider === "google" || listedFor === applied);
  const elevenLabsFresh = () => !hasElevenLabsKey || (cachedElevenLabs !== undefined && now() - cachedElevenLabs.at < CACHE_MS);

  async function elevenLabs(): Promise<TtsModelInfo[]> {
    const response = await request(ELEVENLABS_MODELS_URL, {
      headers: { "xi-api-key": deps.elevenLabsKey! },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error("tts catalog unavailable");
    const items = elevenLabsModelsSchema.parse(await response.json());
    const models = items
      .filter((item) => item.can_do_text_to_speech)
      .map((item): TtsModelInfo => ({
        provider: "elevenlabs",
        id: item.model_id,
        ...(item.name === undefined ? {} : { name: item.name }),
      }));
    return [...new Map(models.map((model) => [model.id, model])).values()];
  }

  async function google(registry: RegistryModel[]): Promise<ModelInfo[]> {
    const models: ModelInfo[] = [];
    let token: string | undefined;
    do {
      const url = new URL("https://generativelanguage.googleapis.com/v1beta/models");
      url.searchParams.set("pageSize", "1000");
      if (token !== undefined) url.searchParams.set("pageToken", token);
      const response = await request(url, { headers: { "x-goog-api-key": deps.googleKey }, signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw new Error("catalog unavailable");
      const page = googlePage.parse(await response.json());
      models.push(...page.models.filter((model) => model.supportedGenerationMethods.includes("generateContent") &&
        !/(?:embedding|transcribe|tts|image|aqa|live|robotics)/i.test(model.name)).map((model) => {
        const id = model.name.replace(/^models\//, "");
        return mergeModelInfo({ ...registry.find((item) => item.provider === "google" && item.id === id), id, provider: "google" },
          { contextTokens: model.inputTokenLimit, maxOutputTokens: model.outputTokenLimit });
      }));
      token = page.nextPageToken;
    } while (token !== undefined);
    return [...new Map(models.map((model) => [model.id, model])).values()];
  }

  /**
   * A block's rows: its own models as the reading gives them (`only` keeps some), so a list shows a change of the file
   * with no refresh. Pi's list rows (live or cached) and the subscription route's code list only fill a model's fields by
   * (provider, id); they never add or hide a model.
   */
  function rowsOf(block: PiBlock, only: (model: PiBlockModel) => boolean = () => true): ModelInfo[] {
    return block.models.filter(only).map((model) => {
      const row = cached.pi?.models.find((item) => item.provider === block.name && item.id === model.id)
        ?? (DISTRIBUTION.isSubscriptionProvider(block.name) ? code.subscription.find((item) => item.id === model.id) : undefined);
      return mergeModelInfo({
        id: model.id, provider: block.name,
        contextTokens: model.contextWindow ?? row?.contextTokens ?? PI_DEFAULT_CONTEXT,
        maxOutputTokens: model.maxTokens ?? row?.maxOutputTokens ?? PI_DEFAULT_MAX_TOKENS,
        thinking: model.reasoning ?? row?.thinking ?? false, vision: model.input?.includes("image") ?? row?.vision ?? false,
        ...(row?.toolUse === undefined ? {} : { toolUse: row.toolUse }),
      });
    });
  }

  /** A block model's price: the block's own cost (per million tokens); the subscription route's stays 0 (mergeModelInfo). */
  function priced(block: PiBlock, row: ModelInfo): ModelInfo {
    const cost = block.models.find((model) => model.id === row.id)?.cost;
    return cost === undefined ? row : mergeModelInfo({ ...row, inputPerMTok: cost.input, outputPerMTok: cost.output, priceSource: "provider" });
  }

  return {
    refresh() {
      current();
      if (fresh("google") && fresh("pi") && elevenLabsFresh()) return Promise.resolve(true);
      refreshing ??= (async () => {
        // The table is shared, but provider failures and cache lifetimes are independent.
        // The reading pi's list is taken for: a change of the file during the listing makes the next refresh list again.
        const reading = applied;
        const pi = await (deps.listPi ?? listPi)().then(parsePiModels).catch(() => undefined);
        const registry = [...baseline.map((model) => ({ ...model, ...pi?.find((item) => item.provider === model.provider && item.id === model.id) })),
          ...(pi?.filter((item) => !baseline.some((model) => model.provider === item.provider && model.id === item.id)) ?? [])];
        const jobs: Promise<boolean>[] = (["google", "pi"] as const).map(async (provider) => {
          if (fresh(provider)) return true;
          try {
            const models = provider === "google" ? await google(registry) : pi?.filter((item) => blocks.some((block) => block.name === item.provider))
              .map((item) => mergeModelInfo(item));
            if (models === undefined || models.length === 0) throw new Error("catalog unavailable");
            const next = { at: now(), models };
            writeAtomic(join(dir, `models-${provider}.json`), JSON.stringify(next));
            if (provider === "pi") {
              rmSync(join(dir, "models-magpie.json"), { force: true });
              listedFor = reading;
            }
            cached[provider] = next;
            sources[provider] = "live";
            return true;
          } catch {
            sources[provider] = cached[provider] === undefined ? "builtin" : "cache";
            return false;
          }
        });
        if (!elevenLabsFresh()) {
          jobs.push((async () => {
            try {
              const models = await elevenLabs();
              if (models.length === 0) throw new Error("tts catalog unavailable");
              const next = { at: now(), models };
              writeAtomic(join(dir, "models-elevenlabs.json"), JSON.stringify(next));
              cachedElevenLabs = next;
              elevenLabsSource = "live";
              return true;
            } catch {
              elevenLabsSource = cachedElevenLabs === undefined ? "builtin" : "cache";
              return false;
            }
          })());
        }
        const results = await Promise.all(jobs);
        return results.every(Boolean);
      })().finally(() => { refreshing = undefined; });
      return refreshing;
    },
    // k-provall-1: `t` is every model of every block, because pi runs tasks and reads every block itself; `c` and
    // `vision` are Google and the models the gateway registers (callable blocks, models on its APIs at an address).
    list(layer) {
      const all = current();
      if (layer === "t") return all.flatMap((block) => rowsOf(block).map((row) => priced(block, row)));
      const callable = all.filter((block) => block.skip === undefined);
      const registered = (model: PiBlockModel) => isGatewayApi(model.api) && isPiAddress(model.baseUrl);
      if (layer === "vision") return callable.flatMap((block) => rowsOf(block, registered).filter((row) => row.vision).map((row) => priced(block, row)));
      // A cached row keeps its identity and capabilities, and its price is taken from
      // pi's registry (the block's own cost covers a block model below).
      const own = (cached.google?.models ?? code.google).map((model) => mergeModelInfo(model, costOf(model.id)));
      const fromBlocks = callable.flatMap((block) => rowsOf(block, registered).filter((row) => row.toolUse !== false && row.id !== "").map((row) => priced(block, row)));
      return [...own.filter((model) => model.toolUse !== false), ...fromBlocks];
    },
    listTts() {
      return [...builtinTts.fish, ...(cachedElevenLabs?.models ?? builtinTts.elevenlabs), ...builtinTts.omnivoice, ...builtinTts.breezeLocal];
    },
    ttsSource() {
      return hasElevenLabsKey ? elevenLabsSource : undefined;
    },
    get(provider, id) {
      const listed = [...this.list("c"), ...(provider === "google" ? [] : this.list("t"))].find((model) => model.provider === provider && model.id === id);
      if (listed) return listed;
      const fallback = [...baseline, ...code.subscription].find((model) => model.provider === provider && model.id === id);
      if (!fallback) return undefined;
      return mergeModelInfo(fallback);
    },
    source: (layer) => sources[layer === "c" ? "google" : "pi"],
  };
}
