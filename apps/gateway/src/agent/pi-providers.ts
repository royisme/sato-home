// The blocks of pi's own `models.json` (k-provall-1): one memo of the file, read again only when it changed, and the
// pi-ai providers built from every block the gateway can call. `agent/configure-models.ts` registers them at start and
// on each change, `wiring/base.ts` wraps the registry so every `getModel` follows the file, and the catalog
// (`config/provider-models.ts`) reads the same memo. Tests replace the path, the fs, the registry, the rows and the API modules.
// A key read here goes only into a provider's `auth` closure: never a stage line, an error or a thrown message, and
// the module never runs a command and never reads an environment variable the file names.
import { readFileSync, statSync } from "node:fs";
import type { Api, Model, ProviderStreams } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { lazyStream } from "@earendil-works/pi-ai/api/lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { createProvider, type MutableModels, type Provider } from "@earendil-works/pi-ai/models";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { z } from "zod";
import {
  isGatewayApi, isPiAddress, PI_DEFAULT_CONTEXT, PI_DEFAULT_MAX_TOKENS, type GatewayApi, type ModelInfo, type PiBlock, type PiBlockModel,
} from "../config/provider-models";
import { DISTRIBUTION } from "../config/distribution";
import type { Stage } from "../ops/log";
import { piModelsPath } from "./pi-models-path";

/** A controller reply never needs more; the catalog's 524288 makes pi's max_tokens overflow and the provider answers 400. */
export const MAX_REPLY_TOKENS = 32768;

/** The pi-ai module of each API the gateway calls; a model on another API serves tasks only. Tests pass fakes. */
export type PiApis = Readonly<Record<GatewayApi, () => ProviderStreams>>;
const APIS: PiApis = {
  "openai-completions": openAICompletionsApi,
  "openai-responses": openAIResponsesApi,
  "anthropic-messages": anthropicMessagesApi,
  "google-generative-ai": googleGenerativeAIApi,
};

/** A cost the block does not give: the registry counts nothing (the catalog prices the model). */
const NO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
/** What a stream of a model its provider no longer holds fails with; nothing is sent. */
const NOT_HELD = "the provider no longer holds this model";

export { piModelsPath };

type BlockBase = PiBlock & {
  label: string;
  /** The provider's address: the block's `baseUrl`, else the built-in provider's. */
  baseUrl?: string;
};
/** One block of the file; a callable one (no `skip`) carries its literal key. */
export type PiFileBlock = (BlockBase & { skip: string }) | (BlockBase & { skip?: undefined; apiKey: string });
/** One reading: the blocks, or one fixed reason (never the parser's text, which can quote a key). */
export type PiFileReading = { version: number; ok: true; blocks: PiFileBlock[] }
  | { version: number; ok: false; reason: "unreadable" | "invalid json" | "no providers" };
export type PiFile = { read(): PiFileReading };
/** The two fs calls of the memo, so a test counts them. */
export type PiFs = {
  statSync(path: string): { size: number; mtimeMs: number; ino: number };
  readFileSync(path: string, encoding: "utf8"): string;
};

const optional = <T extends z.ZodType>(schema: T) => schema.optional().catch(undefined);
const compatSchema = optional(z.record(z.string(), z.unknown()));
const modelSchema = z.object({
  id: z.string().min(1),
  name: optional(z.string()),
  api: optional(z.string()),
  baseUrl: optional(z.string()),
  reasoning: optional(z.boolean()),
  input: optional(z.array(z.enum(["text", "image"]))),
  contextWindow: optional(z.number().positive()),
  maxTokens: optional(z.number().positive()),
  cost: optional(z.object({ input: z.number(), output: z.number(), cacheRead: z.number(), cacheWrite: z.number() })),
  compat: compatSchema,
});
const blockSchema = z.object({
  name: optional(z.string()),
  api: optional(z.string()),
  baseUrl: optional(z.string()),
  apiKey: optional(z.string()),
  headers: z.unknown().optional(),
  oauth: z.unknown().optional(),
  compat: compatSchema,
  models: optional(z.array(z.unknown())),
}).catch({ headers: undefined, oauth: undefined });

type Compat = Record<string, unknown>;
const isRecord = (value: unknown): value is Compat => typeof value === "object" && value !== null;
/** pi's `mergeCompat` (`provider-composer.js`): `over` wins, and four routing keys merge one level down. */
function mergeCompat(base: Compat | undefined, over: Compat | undefined): Compat | undefined {
  if (over === undefined) return base;
  const merged: Compat = { ...base, ...over };
  for (const key of ["openRouterRouting", "vercelGatewayRouting", "chatTemplateKwargs", "chatTemplateArgs"]) {
    const from = base?.[key];
    const to = over[key];
    if (isRecord(from) || isRecord(to)) merged[key] = { ...(isRecord(from) ? from : {}), ...(isRecord(to) ? to : {}) };
  }
  return merged;
}
const withCompat = (model: PiBlockModel, compat: Compat | undefined): PiBlockModel =>
  // The file is the boundary: pi reads `compat` per API and so does pi-ai.
  compat === undefined ? model : { ...model, compat: compat as PiBlockModel["compat"] };

/** pi's `findModelDefaults`: the model of the same id, else one on the asked API, else on openai-completions, else the first. */
const defaultsOf = (models: readonly PiBlockModel[], id: string, api: string | undefined): PiBlockModel | undefined =>
  models.find((model) => model.id === id)
  ?? (api === undefined ? undefined : models.find((model) => model.api === api))
  ?? models.find((model) => model.api === "openai-completions")
  ?? models[0];

/**
 * One block as pi reads it (pi `provider-composer.js`, applyModelsJson and modelFromJson): a built-in provider's models
 * take the block's `baseUrl` and its `compat` over their own; a block model takes its own `api`, else the block's,
 * else its defaults', its own `compat` over the block's, and replaces a model of the same id. A field a block model
 * leaves out stays absent here, so the registry fills it from pi's list row (item 2).
 */
function readBlock(name: string, raw: z.infer<typeof blockSchema>, builtin: Provider | undefined): PiFileBlock {
  const builtinModels = builtin?.getModels() ?? [];
  const models: PiBlockModel[] = builtinModels.map((model) =>
    withCompat({ ...model, baseUrl: raw.baseUrl ?? model.baseUrl }, mergeCompat(model.compat, raw.compat)));
  for (const item of raw.models ?? []) {
    const parsed = modelSchema.safeParse(item);
    if (!parsed.success) continue;
    const { compat: own, api: ownApi, baseUrl: ownUrl, ...fields } = parsed.data;
    const defaults = defaultsOf(models, fields.id, ownApi ?? raw.api);
    const api = ownApi ?? raw.api ?? defaults?.api;
    const baseUrl = ownUrl ?? raw.baseUrl ?? defaults?.baseUrl;
    const given = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
    const model = withCompat({
      ...given, id: fields.id, ...(api === undefined ? {} : { api }), ...(baseUrl === undefined ? {} : { baseUrl }),
    }, mergeCompat(raw.compat, own));
    const at = models.findIndex((one) => one.id === fields.id);
    if (at >= 0) models[at] = model;
    else models.push(model);
  }
  const baseUrl = raw.baseUrl ?? builtin?.baseUrl;
  // A model's address as pi sends it: its own, else the block's.
  for (const [at, model] of models.entries()) if (model.baseUrl === undefined && baseUrl !== undefined) models[at] = { ...model, baseUrl };
  const base: BlockBase = {
    name, label: raw.name ?? builtin?.name ?? name, models,
    ...(baseUrl === undefined ? {} : { baseUrl }),
  };
  const key = raw.apiKey === "" ? undefined : raw.apiKey;
  const skip = key?.startsWith("!") ? "key is a command"
    // pi reads `$NAME` and `${NAME}` anywhere in a value (`resolve-config-value.js`).
    : key?.includes("$") ? "key is a variable"
    : raw.headers !== undefined ? "headers"
    : raw.oauth !== undefined ? "oauth"
    // An empty address or a `{` placeholder in pi's data: pi fills it from its environment when it sends (azure,
    // cloudflare-*, google-vertex); the gateway reads none for a block, so the block's own `baseUrl` does not make it
    // callable.
    : builtinModels.some((model) => !isPiAddress(model.baseUrl) || model.baseUrl.includes("{")) ? "address resolved by pi"
    : !models.some((model) => isGatewayApi(model.api)) ? `api ${raw.api ?? models[0]?.api ?? "none"}`
    : !models.some((model) => isGatewayApi(model.api) && isPiAddress(model.baseUrl)) ? "no address"
    : name === "google" ? "name google"
    : key === undefined ? builtin === undefined ? "no key" : "key from pi's login"
    : undefined;
  if (skip !== undefined || key === undefined) return { ...base, skip: skip ?? "no key" };
  return { ...base, apiKey: key };
}

/** pi's `stripJsonComments` (`utils/json.js`): `//` line comments and trailing commas go, string literals stay. */
const stripJsonComments = (input: string): string => input
  .replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*/g, (match) => (match[0] === "\"" ? match : ""))
  .replace(/"(?:\\.|[^"\\])*"|,(\s*[}\]])/g, (match, tail: string | undefined) => tail ?? (match[0] === "\"" ? match : ""));

function parseFile(text: string | undefined): { ok: true; blocks: PiFileBlock[] } | { ok: false; reason: "unreadable" | "invalid json" | "no providers" } {
  if (text === undefined) return { ok: false, reason: "unreadable" };
  let json: unknown;
  try {
    json = JSON.parse(stripJsonComments(text.startsWith("\uFEFF") ? text.slice(1) : text));
  } catch {
    return { ok: false, reason: "invalid json" };
  }
  const providers = typeof json === "object" && json !== null && "providers" in json ? json.providers : undefined;
  if (typeof providers !== "object" || providers === null || Array.isArray(providers)) return { ok: false, reason: "no providers" };
  const builtins = new Map(builtinProviders().map((provider) => [provider.id, provider]));
  return { ok: true, blocks: Object.entries(providers).map(([name, raw]) => readBlock(name, blockSchema.parse(raw), builtins.get(name))) };
}

/** The memo of pi's models.json: one `stat` when nothing changed; the version grows with each change of the file. */
export function createPiFile(deps: { path?: string; fs?: PiFs } = {}): PiFile {
  const fs = deps.fs ?? { statSync, readFileSync };
  let stamp: string | undefined;
  let reading: PiFileReading = { version: 0, ok: false, reason: "unreadable" };
  return {
    read() {
      const path = deps.path ?? piModelsPath();
      const next = (() => {
        try {
          const stat = fs.statSync(path);
          return `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
        } catch {
          return "absent";
        }
      })();
      if (next === stamp) return reading;
      stamp = next;
      const text = (() => {
        try {
          return next === "absent" ? undefined : fs.readFileSync(path, "utf8");
        } catch {
          return undefined;
        }
      })();
      reading = { version: reading.version + 1, ...parseFile(text) };
      return reading;
    },
  };
}

/** The one memo of the gateway's process; the catalog and the registry read it. */
export const piFile = createPiFile();

/**
 * The models a callable block registers: those on an API the gateway calls at a full address, each with its own `api`, the block's fields
 * where given, else pi's list row, else pi's defaults; the reply cap; the distribution's subscription provider at cost 0 (s-ctl-1, k-public-seam-1).
 */
export function blockModels(block: Extract<PiFileBlock, { apiKey: string }>, rows: readonly ModelInfo[]): Model<Api>[] {
  return block.models.flatMap((model): Model<Api>[] => {
    if (!isGatewayApi(model.api) || !isPiAddress(model.baseUrl)) return [];
    const row = rows.find((item) => item.provider === block.name && item.id === model.id);
    return [{
      ...model, id: model.id, name: model.name ?? model.id, api: model.api, provider: block.name,
      baseUrl: model.baseUrl,
      reasoning: model.reasoning ?? row?.thinking ?? false,
      input: model.input ?? (row?.vision === true ? ["text", "image"] : ["text"]),
      contextWindow: model.contextWindow ?? row?.contextTokens ?? PI_DEFAULT_CONTEXT,
      maxTokens: Math.min(model.maxTokens ?? row?.maxOutputTokens ?? PI_DEFAULT_MAX_TOKENS, MAX_REPLY_TOKENS),
      cost: DISTRIBUTION.isSubscriptionProvider(block.name) ? NO_COST : model.cost ?? NO_COST,
    }];
  });
}

/**
 * The pi-ai provider of one callable block, holding `models`. Its `auth` is the block's literal key only, never an
 * environment variable or pi's login, so the gateway sends no credential the block does not hold (as magpie's was,
 * s-ctl-1). Its streams send its own model of the asked id, never the model object a turn took before a reload, so a
 * request's address and key come from this one registration; an id it does not hold fails and sends nothing.
 */
export function piProvider(block: Extract<PiFileBlock, { apiKey: string }>, models: readonly Model<Api>[], apis: PiApis = APIS): Provider {
  const key = block.apiKey;
  const used = [...new Set(models.map((model) => model.api))].filter(isGatewayApi);
  const base = createProvider({
    id: block.name, name: block.label, ...(block.baseUrl === undefined ? {} : { baseUrl: block.baseUrl }),
    auth: { apiKey: { name: block.name,
      login: async () => ({ type: "api_key" as const, key }),
      resolve: async () => ({ auth: { apiKey: key }, source: "pi models.json" }) } },
    models: [...models],
    api: Object.fromEntries(used.map((api) => [api, apis[api]()])),
  });
  // The registration's own model of an id; the generic is pi-ai's (a model keeps its API), the id is the lookup.
  const own = <T extends Api>(model: Model<T>): Model<T> | undefined => models.find((one) => one.id === model.id) as Model<T> | undefined;
  return {
    ...base,
    stream: (model, context, options) => {
      const mine = own(model);
      return mine === undefined ? lazyStream(model, async () => { throw new Error(NOT_HELD); }) : base.stream(mine, context, options);
    },
    streamSimple: (model, context, options) => {
      const mine = own(model);
      return mine === undefined ? lazyStream(model, async () => { throw new Error(NOT_HELD); }) : base.streamSimple(mine, context, options);
    },
  };
}

/**
 * Keeps the registry on the file: on a newer reading it registers every callable block and deletes every block it
 * registered that is gone or no longer callable, in use or not, so the registry is the last good reading (a turn
 * whose pair is gone falls back, `controllerOf`). A failed reading changes nothing. Returns `sync`: one `stat` when
 * the file did not change.
 */
export function createPiRegistry(deps: {
  models: MutableModels;
  file: PiFile;
  /** pi's list rows, for the fields a block model leaves out. */
  rows: () => readonly ModelInfo[];
  onStage: Stage;
  apis?: PiApis;
}): () => void {
  let applied = 0;
  const registered = new Set<string>();
  return () => {
    const reading = deps.file.read();
    if (reading.version === applied) return;
    applied = reading.version;
    if (!reading.ok) {
      deps.onStage("provider_file_invalid", { reason: reading.reason });
      return;
    }
    const rows = deps.rows();
    for (const block of reading.blocks) {
      if (block.skip !== undefined) {
        deps.onStage("provider_skipped", { name: block.name, reason: block.skip });
        continue;
      }
      const all = blockModels(block, rows);
      deps.models.setProvider(piProvider(block, all, deps.apis));
      registered.add(block.name);
      deps.onStage("provider_registered", { name: block.name, models: all.length });
    }
    for (const name of [...registered.keys()]) {
      const block = reading.blocks.find((one) => one.name === name);
      if (block !== undefined && block.skip === undefined) continue;
      deps.models.deleteProvider(name);
      registered.delete(name);
    }
  };
}

/** The registry whose `getModel` first follows the file: every turn, `known` and the minds read their model through it. */
/**
 * The registry as the old conversation sees it: pi Durable looks its model up on every run, whatever starts it (a
 * voice turn, a steer, an announcement, compaction), so a pair the registry lacks gets `fallback`'s model, with one
 * `controller_model_missing` per missing pair until it resolves again. Every other member is the registry's own; the
 * root keeps its stored pair, so the first run after the file has it again runs on it. Nothing is saved.
 */
export function withFallbackModel(models: MutableModels, fallback: { provider: string; model: string }, onStage: Stage): MutableModels {
  const missing = new Set<string>();
  return new Proxy(models, {
    get(target, key) {
      if (key === "getModel") return (provider: string, id: string) => {
        const pair = `${provider}\0${id}`;
        const own = target.getModel(provider, id);
        if (own !== undefined) {
          missing.delete(pair);
          return own;
        }
        if (!missing.has(pair)) {
          missing.add(pair);
          onStage("controller_model_missing", { mind: "brain", provider, model: id });
        }
        return target.getModel(fallback.provider, fallback.model);
      };
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export function followPiFile(models: MutableModels, sync: () => void): MutableModels {
  return new Proxy(models, {
    get(target, key) {
      if (key === "getModel") return (provider: string, id: string) => {
        sync();
        return target.getModel(provider, id);
      };
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
