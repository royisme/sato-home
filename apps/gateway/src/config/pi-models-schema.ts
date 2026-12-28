// pi's own rules for models.json, so the one writer (`config/pi-models-store.ts`, k-provstore-1) never writes a file
// pi would refuse: pi drops every provider of a file that fails them, not only the edited one. This is
// `ModelsConfigSchema` of pi-coding-agent 1.7.0 (`dist/core/model-config.js:9-90`) with pi-ai's own field schemas, the
// ones pi-coding-agent wraps (`dist/core/pi-ai-schemas.js`); pi-coding-agent is not a dependency of the gateway, so the
// object shape is copied here and the field schemas are imported. TypeBox objects allow other properties, and so do
// these. Caller: the store, before a logout, a backup or a rename.

import { ProviderCompatSchema } from "@earendil-works/pi-ai/providers/compat-schema";
import {
  ModelCostSchema,
  ModelInputLimitsSchema,
  ModelInputModalitySchema,
  ModelPromptCacheSchema,
  ThinkingLevelMapSchema,
} from "@earendil-works/pi-ai/providers/model-schema";
import { compile } from "@earendil-works/pi-schema";

const record = (value: object) => ({ type: "object", additionalProperties: value });
const text = { type: "string", minLength: 1 };
const positive = { type: "number", exclusiveMinimum: 0 };
const headers = record({ type: "string" });
const sampling = record({});
const samplingByLevel = {
  type: "object",
  properties: Object.fromEntries(["off", "minimal", "low", "medium", "high", "xhigh", "max"].map((level) => [level, sampling])),
};
// pi's `PartialModelCostSchema`: the cost schema with no field required, for an override that changes some rates.
// boundary: a TypeBox schema read as a plain record to drop its `required` key
const { required: _required, ...partialCost } = ModelCostSchema as unknown as Record<string, unknown>;
/** The fields a model entry and a `modelOverrides` entry share. */
const shared = {
  name: text,
  reasoning: { type: "boolean" },
  thinkingLevelMap: ThinkingLevelMapSchema,
  input: { type: "array", items: ModelInputModalitySchema },
  inputLimits: ModelInputLimitsSchema,
  promptCache: ModelPromptCacheSchema,
  contextWindow: positive,
  maxTokens: positive,
  samplingParams: sampling,
  samplingParamsByThinkingLevel: samplingByLevel,
  headers,
  compat: ProviderCompatSchema,
};
const model = {
  type: "object", required: ["id"],
  properties: { ...shared, id: text, api: text, baseUrl: text, cost: ModelCostSchema },
};
const override = { type: "object", properties: { ...shared, cost: partialCost } };
const provider = {
  type: "object",
  properties: {
    name: text, baseUrl: text, apiKey: text, api: text, oauth: { const: "radius" }, headers, compat: ProviderCompatSchema,
    authHeader: { type: "boolean" }, models: { type: "array", items: model }, modelOverrides: record(override),
  },
};
const validator = compile({
  type: "object", required: ["providers"],
  properties: { $schema: { type: "string" }, providers: record(provider) },
});

/**
 * Why pi would refuse this models.json, or undefined when it reads it. The reason is fixed text: a segment of the
 * failing path can be a block name, a header name or a model id of the file, and so a pasted key (k-provstore-2).
 */
export const SCHEMA_REFUSAL = "pi would refuse models.json: a value breaks pi's rules (a number, a text or a list in it)";
export function piModelsProblem(json: unknown): string | undefined {
  return validator.check(json) ? undefined : SCHEMA_REFUSAL;
}
