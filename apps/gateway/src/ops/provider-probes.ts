// The provider probes (s-health-1): one free GET per provider, so a dead Gemini or Fish key shows
// up before the owner speaks instead of at the first word. Nothing here transcribes, generates or
// synthesizes: the calls are a model list and an account list, which cost nothing.
//
// The key is only ever a request header: it reaches no log line, no error message and no URL, and a model list leaves
// out any id that holds it.
//
// Callers: `ops/provider-health.ts` (the tracker that reads these) and its own test; `probeBlock` (k-provstore-1):
// the page's provider routes (`channels/page/providers.ts`) and the brain's `provider_test` (`agent/provider-tools.ts`,
// k-provtools-1).

import type { EnvKey } from "../config";
import type { ProviderView } from "../config/pi-models-store";
import { ELEVENLABS_MODELS_URL, isGatewayApi, isPiAddress } from "../config/provider-models";
import { cohereSttUrl } from "../voice/stt-local-cohere";
import { breezeTtsUrl } from "../voice/tts-local-breeze";
import { parseOmnivoiceUrl } from "../voice/tts-omnivoice";
import type { Clock } from "../voice/turn";
import { systemClock, type Probe } from "./health";

export { ELEVENLABS_MODELS_URL };

/** The provider behind one role and the key that opens it. */
/** `baseUrl` is set only for a provider with a local endpoint (magpie, s-ctl-1). */
export type ProviderRole = { provider: string; apiKey: string; baseUrl?: string };

/** The three roles of the voice path; a role without a key cannot be checked at all. */
export type ProviderKeys = { stt?: ProviderRole; llm?: ProviderRole; tts?: ProviderRole };

/** Google's model list: a free GET, and it answers 400 for an invalid key. */
export const GEMINI_MODELS_URL = "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1";

/** Fish's own model list: the public one answers 200 for any key, so `self=true` is what checks it. */
export const FISH_MODELS_URL = "https://api.fish.audio/model?self=true&page_size=1";

/** The env key behind a provider: Google, Fish, ElevenLabs and omnivoice each have their own. */
const ENV_KEY_OF: Record<string, EnvKey> = {
  google: "GEMINI_API_KEY",
  fish: "FISH_AUDIO_API_KEY",
  elevenlabs: "ELEVENLABS_API_KEY",
  omnivoice: "OMNIVOICE_API_KEY",
};

/** The local services' health pages: no key, so each is its own role (the address is the service's). */
const LOCAL_HEALTH: Record<string, () => string> = {
  "breeze-local": () => new URL("/health", breezeTtsUrl()).href,
  "cohere-local": () => new URL("/health", cohereSttUrl()).href,
};

/** How long one probe waits before it gives up: the request is aborted and the probe fails. */
const PROBE_TIMEOUT_MS = 10_000;

/** One provider's endpoint and the header that carries its key. */
const endpointOf = ({ provider, apiKey, baseUrl }: ProviderRole): { url: string; headers: Record<string, string> } | undefined => {
  if (provider === "magpie" && baseUrl !== undefined) return { url: `${baseUrl.replace(/\/+$/, "")}/models`, headers: { Authorization: `Bearer ${apiKey}` } };
  if (provider === "google") return { url: GEMINI_MODELS_URL, headers: { "x-goog-api-key": apiKey } };
  if (provider === "fish") return { url: FISH_MODELS_URL, headers: { Authorization: `Bearer ${apiKey}` } };
  if (provider === "elevenlabs") return { url: ELEVENLABS_MODELS_URL, headers: { "xi-api-key": apiKey } };
  const health = LOCAL_HEALTH[provider];
  if (health !== undefined) return { url: health(), headers: {} };
  return undefined;
};

/**
 * The three roles, built from the config's providers and the env the server already reads: the
 * key of each role's provider. STT uses Google when its pick has no key (d-sttpick-2); other roles
 * without a key are left out and their probes fail.
 */
export function providerKeys(deps: {
  providers: { stt: { provider: string }; llm: { provider: string }; tts: { provider: string } };
  env: Partial<Record<EnvKey, string>>;
  magpie?: { baseUrl: string; apiKey: string };
}): ProviderKeys {
  const role = (provider: string): ProviderRole | undefined => {
    if (provider === "magpie") return deps.magpie === undefined ? undefined : { provider, ...deps.magpie };
    if (LOCAL_HEALTH[provider] !== undefined) return { provider, apiKey: "" };
    // omnivoice needs its endpoint too (k-omnivoice-url-1): without a valid one it cannot speak, so its probe fails.
    if (provider === "omnivoice" && parseOmnivoiceUrl(deps.env.OMNIVOICE_URL) === undefined) return undefined;
    const envKey = ENV_KEY_OF[provider];
    const apiKey = envKey === undefined ? undefined : deps.env[envKey];
    return apiKey === undefined || apiKey === "" ? undefined : { provider, apiKey };
  };
  return {
    stt: role(deps.providers.stt.provider) ?? role("google"),
    llm: role(deps.providers.llm.provider),
    tts: role(deps.providers.tts.provider),
  };
}

/**
 * The three probes, one per role. A probe answers `ok` when the provider accepted the key,
 * `failed` when it did not (a rejected key, a refused connection, a timeout) and `unknown` when
 * there is no endpoint for the provider, which is the one answer that changes no state.
 */
export function createProviderProbes(deps: {
  /** The server's own fetch; a test injects a fake, so no test ever reaches a provider. */
  fetch: typeof fetch;
  keys: ProviderKeys;
  clock?: Clock;
}): Probe[] {
  const clock = deps.clock ?? systemClock;
  const probe = (name: string, role: ProviderRole | undefined): Probe => ({
    name,
    check: async () => {
      if (role === undefined) return "failed";
      const endpoint = endpointOf(role);
      if (endpoint === undefined) return "unknown";
      const controller = new AbortController();
      const timer = clock.setTimer(() => controller.abort(), PROBE_TIMEOUT_MS);
      try {
        const response = await deps.fetch(endpoint.url, {
          method: "GET",
          headers: endpoint.headers,
          signal: controller.signal,
        });
        return response.ok ? "ok" : "failed";
      } catch {
        return "failed";
      } finally {
        clock.clearTimer(timer);
      }
    },
  });
  return [
    probe("stt", deps.keys.stt),
    probe("llm", deps.keys.llm),
    probe("tts", deps.keys.tts),
  ];
}

/** The most model ids one block's probe returns. */
const PROBE_MODELS_MAX = 200;

/** One block's probe: the endpoint's status and its model ids; `error` is a fixed text, never the answer's body or the key. */
export type BlockProbe = { ok: boolean; status: number; models: string[]; error?: string };

/** The ids of a model list: `data[].id` (OpenAI, Anthropic) or `models[].name` without its `models/` (Google). */
function modelIds(body: unknown): string[] | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const list = "data" in body && Array.isArray(body.data) ? body.data : "models" in body && Array.isArray(body.models) ? body.models : undefined;
  return list?.flatMap((item: unknown) => {
    if (typeof item !== "object" || item === null) return [];
    if ("id" in item && typeof item.id === "string") return [item.id];
    return "name" in item && typeof item.name === "string" ? [item.name.replace(/^models\//, "")] : [];
  });
}

/**
 * One provider block's model list (k-provstore-1), the test behind the owner's provider form: a GET on the block's
 * address by its API, with the key as the API's header and no key header when the block has none. It sends nothing
 * for a block with a key that k-provall-1's reader skips (a fixed error; a block with no models on a gateway
 * API, `api <api>`, is still probed), and when a model has its own
 * address (pi calls that one instead), and follows no redirect, because a redirect would carry
 * `x-api-key` or `x-goog-api-key` to another host. It ends within `PROBE_TIMEOUT_MS` or when `signal` aborts. Its answer
 * leaves out a model id that holds the key it sent, because an endpoint may echo it and the page and the brain read the
 * answer. A test passes a fake fetch and clock, so no test reaches a provider.
 */
export async function probeBlock(
  view: Pick<ProviderView, "api" | "baseUrl" | "models" | "modelAddress" | "key" | "skip">,
  key: string | undefined,
  signal: AbortSignal,
  deps: { fetch?: typeof fetch; clock?: Clock } = {},
): Promise<BlockProbe> {
  const failed = (error: string, status = 0): BlockProbe => ({ ok: false, status, models: [], error });
  // A key goes only where the gateway itself would send it: k-provall-1's reader verdict, from the same reading.
  // One exception: a block with no models yet (the reader says `api <api>`) on a gateway API, whose model list the
  // Test button exists to read; its address is the block's own, where pi would send.
  const listing = view.models.length === 0 && isGatewayApi(view.api) && view.skip === `api ${view.api}`;
  // Fixed text: the reader's reason can hold the block's own api value (k-provstore-2).
  if (view.key !== "none" && view.skip !== undefined && !listing) return failed("the gateway does not call this provider");
  if (view.modelAddress) return failed("a model has its own address");
  if (!isPiAddress(view.baseUrl)) return failed("the provider has no http: or https: address");
  const root = view.baseUrl.replace(/\/+$/, "");
  const header = (name: string, value: string): Record<string, string> => (key === undefined ? {} : { [name]: value });
  const endpoint = view.api === "openai-completions" || view.api === "openai-responses"
    ? { url: `${root}/models`, headers: header("Authorization", `Bearer ${key}`) }
    : view.api === "anthropic-messages"
      ? { url: `${root}/v1/models`, headers: { ...header("x-api-key", key ?? ""), "anthropic-version": "2023-06-01" } }
      : view.api === "google-generative-ai"
        ? { url: `${root}/models`, headers: header("x-goog-api-key", key ?? "") }
        : undefined;
  if (endpoint === undefined) return failed("the provider's api has no model list here");
  if (signal.aborted) return failed("stopped");
  const clock = deps.clock ?? systemClock;
  const controller = new AbortController();
  const stop = (): void => controller.abort();
  signal.addEventListener("abort", stop, { once: true });
  const timer = clock.setTimer(stop, PROBE_TIMEOUT_MS);
  try {
    const response = await (deps.fetch ?? fetch)(endpoint.url, { method: "GET", headers: endpoint.headers, redirect: "manual", signal: controller.signal });
    if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) return failed("redirect", response.status);
    // A provider can echo the key in its error body, so only the status is said.
    if (!response.ok) return failed(`the endpoint answered ${response.status}`, response.status);
    let body: unknown;
    try {
      body = await response.json();
    } catch (error) {
      // A body that stalls past the deadline is a timeout, not an answer (the outer catch says so).
      if (controller.signal.aborted) throw error;
      return { ok: true, status: response.status, models: [], error: "the answer is not JSON" };
    }
    const ids = modelIds(body);
    if (ids === undefined) return { ok: true, status: response.status, models: [], error: "the answer holds no model list" };
    // An endpoint may echo the key in an id, and the answer reaches the page and the brain's context (k-provtools-1
    // revision 2): such an id goes before the list is capped.
    const shown = key === undefined ? ids : ids.filter((id) => !id.includes(key));
    return { ok: true, status: response.status, models: shown.slice(0, PROBE_MODELS_MAX) };
  } catch {
    return failed(controller.signal.aborted ? "timed out or stopped" : "the request failed");
  } finally {
    clock.clearTimer(timer);
    signal.removeEventListener("abort", stop);
  }
}
