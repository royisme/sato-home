// Decision-model list for the Telegram judge picker (k-judgepick-1, k-geminidecision-1), built by
// agent/configure-models.ts. Merges direct provider models with the distribution's own discovery
// (`DISTRIBUTION.discoverExtraJudgeModels`, k-public-seam-1); tests replace the endpoint, fetch and
// directModels; discovery keeps its last good list.
import { DISTRIBUTION } from "../config/distribution";
import type { PrivateEndpoint } from "../config/distribution-types";

export function createJudgeModels(deps: {
  endpoint?: () => PrivateEndpoint | undefined;
  fetch?: typeof fetch;
  /** Decision models available directly without discovery (k-geminidecision-1). */
  directModels?: string[];
} = {}): { refresh(): Promise<void>; list(): string[] } {
  const directModels = deps.directModels ?? [];
  let models: string[] = [];
  return {
    async refresh() {
      // No answer (no endpoint, a failed request, a malformed body) keeps the previous choices available.
      models = await DISTRIBUTION.discoverExtraJudgeModels({
        ...(deps.endpoint === undefined ? {} : { endpoint: deps.endpoint }),
        ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
      }) ?? models;
    },
    list: () => [...new Set([...directModels, ...models])],
  };
}
