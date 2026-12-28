// The public distribution (k-public-seam-1): Google defaults, no subscription route, no private endpoint, no reviewer
// route and no scheduled verify run. It names no private provider, host or protocol, so a public checkout builds with
// this file alone. `config/distribution.ts` selects it in a public export; `config/distribution.test.ts` proves it.
import type { DistributionPolicy } from "./distribution-types";

/** The one Google model every default layer runs on. */
const GOOGLE_MODEL = "gemini-3.5-flash-lite";

export const DISTRIBUTION: DistributionPolicy = {
  id: "public",
  subscriptionPrefix: undefined,
  subscriptionProvider: undefined,
  defaults: {
    // Off by default: the brain alone answers voice until the owner picks a mouth model.
    mouth: { provider: "google", model: GOOGLE_MODEL, thinking: "low", enabled: false },
    judge: { model: "off" },
    task: { defaultModel: `google/${GOOGLE_MODEL}`, allowlist: [`google/${GOOGLE_MODEL}`] },
    vision: { model: `google/${GOOGLE_MODEL}`, allowlist: [`google/${GOOGLE_MODEL}`] },
    allowedDomains: ["registry.npmjs.org", "github.com"],
    reviewer: { models: [], maxPerTask: 10 },
  },
  canaryModel: `google/${GOOGLE_MODEL}`,
  scheduleVerifyJob: false,
  judgeModelDescription: "The judge's model id: an id starting with \"google/\" is asked at Google's Decisions API with GEMINI_API_KEY; \"off\" means no judge call, so the brain wakes only by the conversation's states or the mouth's hand-off (k-jevoff-1, k-geminidecision-1).",
  judgeBlockDescription: "The model that decides, for each owner message on voice, whether the agent's brain is woken (Google's Decisions API for google/* ids).",
  reviewerModelsDescription: "The reviewer's model identifiers in order; this build has no reviewer route, so the list stays empty and every gray-zone action asks the owner.",
  isSubscriptionModel: () => false,
  isSubscriptionProvider: () => false,
  // No reviewer route: owner words are never sent to an endpoint the owner did not choose.
  isAllowedReviewerModel: () => false,
  reviewerModelError: "this build has no reviewer route: leave reviewer.models empty",
  readPrivateEndpoint: () => undefined,
  discoverExtraJudgeModels: async () => [],
  callExtraJudgeModel: async () => ({ error: "judge model is not supported", ms: 0 }),
  reviewWireModel: () => undefined,
  usesPrivateRoute: () => false,
};
