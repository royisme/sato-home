// The distribution seam (k-public-seam-1): what differs between the owner's private build and the public one. Types
// only, so a module that names the policy loads no distribution. `config/distribution.ts` picks the one in use;
// `distribution.private.ts` and `distribution.public.ts` implement it.
import type { JudgeAnswer, JudgeInput } from "../controller/gemini-decisions";
import type { AppConfig } from "./schema";

/** A private model endpoint: an OpenAI-shaped base URL and its bearer key, read from pi's models.json. */
export type PrivateEndpoint = { baseUrl: string; apiKey: string };

/** How a judge call reaches the network: the endpoint and fetch a test replaces. */
export type ExtraJudgeDeps = {
  endpoint?: () => PrivateEndpoint | undefined;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
};

export type DistributionPolicy = {
  id: "private" | "public";
  /** The model-id prefix of the subscription route (0 USD per token); undefined when there is none. */
  subscriptionPrefix: string | undefined;
  /** The provider block of that route; undefined when there is none. */
  subscriptionProvider: string | undefined;
  /** The schema defaults that name models, routes or hosts. */
  defaults: {
    mouth: { provider: string; model: string; thinking: string; enabled: boolean };
    judge: { model: string };
    task: { defaultModel: string; allowlist: string[] };
    vision: { model: string; allowlist: string[] };
    allowedDomains: string[];
    reviewer: { models: string[]; maxPerTask: number };
  };
  /** The model the daily canary task runs on. */
  canaryModel: string;
  /** Whether the host schedules the gateway's own `verify:real smoke` run (s-verify-4). */
  scheduleVerifyJob: boolean;
  /** The `controller.judge.model` field's description. */
  judgeModelDescription: string;
  /** The `controller.judge` block's description. */
  judgeBlockDescription: string;
  /** The `reviewer.models` field's description. */
  reviewerModelsDescription: string;
  /** Whether a task on `model` costs the owner no USD. */
  isSubscriptionModel(model: string): boolean;
  /** Whether a provider block's models cost the owner no USD. */
  isSubscriptionProvider(provider: string): boolean;
  /** Whether `id` may be a reviewer model: the reviewer sends owner words to it. */
  isAllowedReviewerModel(id: string): boolean;
  /** The schema message for a refused reviewer model. */
  reviewerModelError: string;
  /** The private endpoint from pi's models.json at `path` (default: pi's own); undefined when absent. */
  readPrivateEndpoint(path?: string): PrivateEndpoint | undefined;
  /** Decision-model ids beyond Google's; undefined when the answer is missing, so the caller keeps its last list. */
  discoverExtraJudgeModels(deps: ExtraJudgeDeps): Promise<string[] | undefined>;
  /** One judge call for a model id that is not `google/*`; a failure is an error answer, never a throw. */
  callExtraJudgeModel(input: JudgeInput & { model: string }, deps: ExtraJudgeDeps): Promise<JudgeAnswer>;
  /** The id the reviewer's endpoint knows for a config id; undefined when this build has no such route. */
  reviewWireModel(model: string): string | undefined;
  /** Whether any enabled layer of `config` routes through the private endpoint (`homeagent doctor`). */
  usesPrivateRoute(config: AppConfig): boolean;
};
