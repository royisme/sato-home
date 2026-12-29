// The loaded model of each local voice service (k-localname-1): the config stores the service's
// own name, so only the service knows which model it holds. `refresh` asks each service's
// `/v1/models` when /model or the page's Models view opens; nothing else asks. A test passes a
// fake fetch, so no test reaches a service unless it starts a loopback fake.
//
// Callers: `agent/model-choice.ts` (the holder's localModel/refreshLocalModels),
// `ops/provider-probes.ts` (the one service address behind its /health) and its own test.

import { LOCAL_PROVIDERS } from "../config/model-lists";
import { cohereSttUrl } from "./stt-local-cohere";
import { breezeTtsUrl } from "./tts-local-breeze";

type LocalProvider = (typeof LOCAL_PROVIDERS)[number];

/** How long one service's model list may take; the page waits 1500 ms for its refreshes. */
const LOCAL_MODELS_TIMEOUT_MS = 1000;

/**
 * The one map from a local provider's name to its service address (its origin): the endpoints
 * in `voice/stt-local-cohere.ts` and `voice/tts-local-breeze.ts` carry the env override, and both
 * `/health` and `/v1/models` sit at that origin.
 */
export const LOCAL_SERVICE_URLS: Record<LocalProvider, () => string> = {
  "cohere-local": () => new URL(cohereSttUrl()).origin,
  "breeze-local": () => new URL(breezeTtsUrl()).origin,
};

const isLocalProvider = (provider: string): provider is LocalProvider =>
  (LOCAL_PROVIDERS as readonly string[]).includes(provider);

/** One local service's loaded model id, or null when it gave no usable answer. */
async function fetchLoadedModel(request: typeof fetch, provider: LocalProvider): Promise<string | null> {
  try {
    const response = await request(new URL("/v1/models", LOCAL_SERVICE_URLS[provider]()).href, {
      method: "GET",
      signal: AbortSignal.timeout(LOCAL_MODELS_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const body: unknown = await response.json();
    if (typeof body !== "object" || body === null || !("data" in body) || !Array.isArray(body.data)) return null;
    const first: unknown = body.data[0];
    if (typeof first !== "object" || first === null || !("id" in first) || typeof first.id !== "string") return null;
    return first.id;
  } catch {
    return null;
  }
}

/**
 * Tracks both local services' loaded model names: `refresh` asks both at once with a 1 s timeout
 * each, never throws, and holds `data[0].id` or null (an old name is never kept); `name` is
 * undefined for a provider that is not local.
 */
export function createLocalModels(deps: { fetch?: typeof fetch } = {}): {
  refresh(): Promise<void>;
  name(provider: string): string | null | undefined;
} {
  const request = deps.fetch ?? fetch;
  const names = new Map<LocalProvider, string | null>(LOCAL_PROVIDERS.map((provider) => [provider, null]));
  // A newer refresh owns the names from the moment it starts (E8): an older answer never overwrites it.
  let generation = 0;
  return {
    async refresh() {
      generation += 1;
      const mine = generation;
      const results = await Promise.all(LOCAL_PROVIDERS.map(async (provider) => [provider, await fetchLoadedModel(request, provider)] as const));
      if (mine !== generation) return;
      for (const [provider, name] of results) names.set(provider, name);
    },
    name(provider) {
      return isLocalProvider(provider) ? names.get(provider) ?? null : undefined;
    },
  };
}
