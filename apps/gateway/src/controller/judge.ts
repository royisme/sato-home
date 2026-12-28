// Fast judge in front of the brain (k-jev-1, k-geminidecision-1): routes an owner message as
// `fast`, `big` or `clarify` either directly through Google's Gemini Decisions API (`google/*`) or
// through the distribution's own judge call (`DISTRIBUTION.callExtraJudgeModel`, k-public-seam-1). It chooses no word and no model for the reply;
// `coordinator/brain-judge.ts` applies the one rule that turns its answer into "wake the brain or
// not". A failure never throws: it is an `error` answer, and the rule wakes the brain on a timeout
// or another error, and not on `no_endpoint`.
//
// Caller: `coordinator/brain-judge.ts`. A test passes a fake `fetch` and an endpoint or Gemini key.

import { DISTRIBUTION } from "../config/distribution";
import type { PrivateEndpoint } from "../config/distribution-types";
import {
  formatJudgeConversation,
  JUDGE_NO_ENDPOINT,
  JUDGE_TIMEOUT,
  JUDGE_TIMEOUT_MS,
  judgeWithGemini,
  ROUTING_CRITERIA,
  type JudgeAnswer,
  type JudgeInput,
  type JudgeLine,
} from "./gemini-decisions";

export {
  formatJudgeConversation,
  JUDGE_NO_ENDPOINT,
  JUDGE_TIMEOUT,
  JUDGE_TIMEOUT_MS,
  ROUTING_CRITERIA,
  type JudgeAnswer,
  type JudgeInput,
  type JudgeLine,
};

/** Direct Google Gemini decision model id selectable without discovery (k-geminidecision-1). */
export const GEMINI_DECISION_MODEL = "google/gemini-decision-1";

export type JudgeDeps = {
  model: string;
  endpoint?: () => PrivateEndpoint | undefined;
  geminiKey?: string;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
};

/** Returns whether `model` is served directly by Google's Gemini Decisions API. */
export function isGeminiDecisionModel(model: string): boolean {
  return model.startsWith("google/");
}

export async function judge(input: JudgeInput, deps: JudgeDeps): Promise<JudgeAnswer> {
  if (isGeminiDecisionModel(deps.model)) {
    return judgeWithGemini(input, { model: deps.model, apiKey: deps.geminiKey, fetch: deps.fetch });
  }
  return DISTRIBUTION.callExtraJudgeModel({ ...input, model: deps.model }, {
    ...(deps.endpoint === undefined ? {} : { endpoint: deps.endpoint }),
    ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
  });
}
