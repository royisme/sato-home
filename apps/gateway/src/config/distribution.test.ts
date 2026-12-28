// Purpose: proves the public distribution (k-public-seam-1): it names no private provider or host, refuses every
// reviewer model, treats nothing as free, makes no network call, and the active distribution is this one.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { DISTRIBUTION as ACTIVE } from "./distribution";
import { DISTRIBUTION as PUBLIC } from "./distribution.public";
import { defaultConfig } from "./schema";

/** A fetch that records every call and must never be reached. */
const counting = () => {
  const calls: string[] = [];
  const fetchImpl = async (url: string) => {
    calls.push(url);
    return new Response("{}");
  };
  return { calls, fetchImpl };
};

test("this build runs the public distribution", () => {
  expect(ACTIVE).toBe(PUBLIC);
  expect(PUBLIC.id).toBe("public");
});

test("the public defaults use Google models, keep the mouth and judge off and name no reviewer", () => {
  const config = defaultConfig();
  expect(config.controller.mouth.enabled).toBe(false);
  expect(config.controller.judge.model).toBe("off");
  expect(config.task.defaultModel.startsWith("google/")).toBe(true);
  expect(config.roles.vision.model.startsWith("google/")).toBe(true);
  expect(config.reviewer.models).toEqual([]);
  expect(config.executor.allowedDomains).toEqual(["registry.npmjs.org", "github.com"]);
  expect(PUBLIC.subscriptionPrefix).toBeUndefined();
  expect(PUBLIC.subscriptionProvider).toBeUndefined();
  expect(PUBLIC.scheduleVerifyJob).toBe(false);
  expect(PUBLIC.canaryModel.startsWith("google/")).toBe(true);
});

test("the public distribution file names no private route or local port", () => {
  const source = readFileSync(new URL("./distribution.public.ts", import.meta.url), "utf8");
  expect(source.includes("127.0.0.1:")).toBe(false);
  expect(JSON.stringify(PUBLIC.defaults).includes("127.0.0.1")).toBe(false);
});

test("nothing is free, every reviewer model is refused and there is no endpoint", () => {
  expect(PUBLIC.isSubscriptionModel("google/gemini-3.5-flash-lite")).toBe(false);
  expect(PUBLIC.isSubscriptionProvider("google")).toBe(false);
  expect(PUBLIC.isAllowedReviewerModel("google/gemini-3.5-flash-lite")).toBe(false);
  expect(PUBLIC.reviewWireModel("google/gemini-3.5-flash-lite")).toBeUndefined();
  expect(PUBLIC.readPrivateEndpoint()).toBeUndefined();
  expect(PUBLIC.usesPrivateRoute(defaultConfig())).toBe(false);
});

test("the judge calls send nothing, even with an endpoint offered", async () => {
  const { calls, fetchImpl } = counting();
  const endpoint = () => ({ baseUrl: "http://127.0.0.1:1/v1", apiKey: "fixture-key" });
  expect(await PUBLIC.discoverExtraJudgeModels({ endpoint, fetch: fetchImpl })).toEqual([]);
  const answer = await PUBLIC.callExtraJudgeModel(
    { model: "vendor/judge-1", text: "hi", lines: [], signal: new AbortController().signal },
    { endpoint, fetch: fetchImpl },
  );
  expect(answer).toEqual({ error: "judge model is not supported", ms: 0 });
  expect(calls).toEqual([]);
});
