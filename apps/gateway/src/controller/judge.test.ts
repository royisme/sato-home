// The judge's call to magpie's systemone endpoint is the measured one, its answer is read from answers.addressed, and every failure is an error answer, with no key in it (k-jev-1, k-gate-1).
import { expect, test } from "bun:test";
import { addressedQuestion, GEMINI_DECISIONS_URL } from "./gemini-decisions";
import { GEMINI_DECISION_MODEL, isGeminiDecisionModel, judge } from "./judge";
import { privateRouteTest } from "../../test/distribution-fixture";

const KEY = ["sk", "judge", "key"].join("-");
const input = (signal = new AbortController().signal) => ({
  text: "明天要带伞吗",
  lines: [{ who: "owner" as const, text: "嗨" }, { who: "agent" as const, text: "早啊" }],
  signal,
});
const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

/** A fake `fetch` that records its calls and answers with `reply`. */
const fakeFetch = (reply: (signal: AbortSignal) => Promise<Response>) => {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetcher = async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return reply(init.signal ?? new AbortController().signal);
  };
  return { fetcher, calls };
};

privateRouteTest("the body is the measured one, and the URL rule holds for a base with and without /v1", async () => {
  const fake = fakeFetch(async () => ok({ answers: { addressed: { choice: "to_assistant", confidence: 0.97 } } }));
  const answer = await judge({ ...input(), name: "Luka" }, { model: "typesafe/jev-1.14", endpoint: () => ({ baseUrl: "http://magpie.example", apiKey: KEY }), fetch: fake.fetcher });
  expect(answer).toMatchObject({ choice: "to_assistant", confidence: 0.97 });
  await judge(input(), { model: "typesafe/jev-1.14", endpoint: () => ({ baseUrl: "http://magpie.example/v1", apiKey: KEY }), fetch: fake.fetcher });
  expect(fake.calls.map((call) => call.url)).toEqual(["http://magpie.example/v1/systemone", "http://magpie.example/v1/systemone"]);
  const { init } = fake.calls[0]!;
  expect(init.method).toBe("POST");
  expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${KEY}`);
  expect(JSON.parse(init.body as string)).toEqual({
    model: "typesafe/jev-1.14",
    state: { message: "voice in the room: 嗨\nassistant: 早啊\nvoice in the room: 明天要带伞吗" },
    questions: {
      addressed: {
        type: "choice",
        instructions: "A voice assistant named Luka stands on a desk in a home. Its microphone hears everything in the room: talk between people, phone calls, a TV, a language lesson. Decide if the last line was said to the assistant.",
        criteria: {
          to_assistant: "said to the assistant: its name, a request, a question for it, a greeting, or a reply to what it just said",
          not_to_assistant: "not said to the assistant: people talking to each other, a call, a lesson, a TV, or a scrap of talk",
        },
      },
    },
  });
  expect(JSON.parse(fake.calls[1]!.init.body as string).questions).toEqual({ addressed: addressedQuestion() });
});

privateRouteTest("a timeout, a non-200, a shapeless answer and a failure that names the key return an error and never the key", async () => {
  const endpoint = () => ({ baseUrl: "http://magpie.example", apiKey: KEY });
  // Like fetch: a signal that aborts rejects the call with the signal's reason, which for the 1 s limit is a TimeoutError.
  const waits = fakeFetch((signal) => new Promise<Response>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })));
  expect(await judge(input(), { model: "m", endpoint, fetch: waits.fetcher })).toMatchObject({ error: "timeout" });
  const status = fakeFetch(async () => new Response("no", { status: 503 }));
  expect(await judge(input(), { model: "m", endpoint, fetch: status.fetcher })).toMatchObject({ error: "status 503" });
  const shapeless = fakeFetch(async () => ok({ answers: {} }));
  expect(await judge(input(), { model: "m", endpoint, fetch: shapeless.fetcher })).toMatchObject({ error: "no addressed answer" });
  const leaky = fakeFetch(async () => { throw new Error(`connect failed with Bearer ${KEY} ${"x".repeat(300)}`); });
  const failed = await judge(input(), { model: "m", endpoint, fetch: leaky.fetcher });
  expect("error" in failed && failed.error).toBeTruthy();
  expect(JSON.stringify(failed)).not.toContain(KEY);
  expect("error" in failed && failed.error.length).toBeLessThanOrEqual(200);
});

privateRouteTest("the caller's abort ends the call as an error, and no endpoint is an error with no call", async () => {
  const controller = new AbortController();
  const waits = fakeFetch((signal) => new Promise<Response>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })));
  const pending = judge(input(controller.signal), { model: "m", endpoint: () => ({ baseUrl: "http://magpie.example", apiKey: KEY }), fetch: waits.fetcher });
  controller.abort();
  expect(await pending).toMatchObject({ error: expect.any(String) });
  const none = fakeFetch(async () => ok({}));
  expect(await judge(input(), { model: "m", endpoint: () => undefined, fetch: none.fetcher })).toEqual({ error: "no_endpoint", ms: 0 });
  expect(none.calls).toHaveLength(0);
});

privateRouteTest("google/* models dispatch to Gemini Decisions API while other models keep calling magpie systemone (k-geminidecision-1)", async () => {
  expect(isGeminiDecisionModel(GEMINI_DECISION_MODEL)).toBe(true);
  expect(isGeminiDecisionModel("typesafe/jev-1.14")).toBe(false);

  const fake = fakeFetch(async () => ok({
    answers: {
      addressed: { choice: "to_assistant", confidence: 0.94 },
      tone: { choice: "happy", confidence: 0.9 },
    },
  }));
  const geminiKey = ["AIza", "dispatch", "key"].join("-");
  const geminiAnswer = await judge(
    { ...input(), audio: new Int16Array([1, 2, 3]) },
    { model: GEMINI_DECISION_MODEL, geminiKey, endpoint: () => ({ baseUrl: "http://magpie.example", apiKey: KEY }), fetch: fake.fetcher },
  );
  expect(geminiAnswer).toMatchObject({ choice: "to_assistant", confidence: 0.94, tone: { label: "happy", confidence: 0.9 } });
  expect(fake.calls[0]!.url).toBe(GEMINI_DECISIONS_URL);
  expect((fake.calls[0]!.init.headers as Record<string, string>)["x-goog-api-key"]).toBe(geminiKey);

  const magpieAnswer = await judge(
    input(),
    { model: "typesafe/jev-1.14", geminiKey, endpoint: () => ({ baseUrl: "http://magpie.example", apiKey: KEY }), fetch: fake.fetcher },
  );
  expect(magpieAnswer).toMatchObject({ choice: "to_assistant", confidence: 0.94 });
  expect(fake.calls[1]!.url).toBe("http://magpie.example/v1/systemone");
  expect((fake.calls[1]!.init.headers as Record<string, string>).Authorization).toBe(`Bearer ${KEY}`);
});
