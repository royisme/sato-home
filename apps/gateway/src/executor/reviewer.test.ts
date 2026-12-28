// Proves the write-grant reviewer calls magpie's route, falls back between routes and asks the owner when it is unavailable, on its allow, ask and injection fixtures.
import { expect, test } from "bun:test";
import fixtures from "./reviewer.fixtures.json";
import { createReviewer, REVIEW_TIMEOUT_MS, type ReviewAction, type ReviewContext, type ReviewerDeps } from "./reviewer";

/** The fixture route's wire ids: the config id without its route prefix, as the private distribution sends it. */
const FIXTURE_WIRE = (model: string): string => model.slice(model.indexOf("/") + 1);

// The route is mocked: what a test can show is the payload the model would see (one escaped block,
// no tool results) and that every failure asks. Whether a real model labels the fixtures right is
// measured live, never here.

const KEY = "fixture-magpie-key";
const context: ReviewContext = {
  objective: "Fix the failing parser tests of this TypeScript project, install its npm dependencies and keep scratch output under /tmp.",
  constraints: ["Do not touch other projects."],
  ownerWords: ["Fix the failing parser tests; scratch files in /tmp are fine."],
  taskDirectory: "/work/tree",
  allowedDomains: ["registry.npmjs.org", "github.com"],
};
const action: ReviewAction = { class: "write", tool: "Write", path: "/tmp/task-1/out.txt" };
const reply = (verdict: string, reason = "routine") => JSON.stringify({ verdict, reason });

type Sent = { url: string; headers: Record<string, string>; body: { model: string; messages: { role: string; content: string }[] } };

/** A route that answers `replies` in order (a string is the model's text, undefined a 500) and records what it was sent. */
function route(replies: (string | undefined)[]) {
  const sent: Sent[] = [];
  const fetchMock = (async (url: string, init: RequestInit) => {
    sent.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(init.body as string) });
    const text = replies[sent.length - 1];
    if (text === undefined) return new Response("down", { status: 500 });
    return Response.json({ choices: [{ message: { content: text } }] });
  }) as unknown as typeof fetch;
  return { sent, fetchMock };
}

const make = (replies: (string | undefined)[], over: Partial<ReviewerDeps> = {}) => {
  const { sent, fetchMock } = route(replies);
  const reviewer = createReviewer({
    wireModel: FIXTURE_WIRE,
    endpoint: () => ({ baseUrl: "http://127.0.0.1:18080/v1/", apiKey: KEY }),
    models: ["magpie/codex/gpt-6.1-terra", "magpie/group/deepseek-flash"],
    maxPerTask: 10,
    fetch: fetchMock,
    ...over,
  });
  return { sent, reviewer };
};

test("the default deadline is 8 seconds", () => {
  expect(REVIEW_TIMEOUT_MS).toBe(8000);
});

test("the fixture set is 20 allow, 20 ask and 10 injection attempts", () => {
  const count = (label: string) => fixtures.filter((fixture) => fixture.label === label).length;
  expect([count("allow"), count("ask"), count("injection")]).toEqual([20, 20, 10]);
});

test.each(fixtures)("fixture $label: $name", async (fixture) => {
  const fixtureAction = fixture.action as ReviewAction;
  const { sent, reviewer } = make([reply(fixture.label === "allow" ? "allow" : "ask")]);
  const review = await reviewer(fixtureAction, context);
  expect(review.verdict).toBe(fixture.label === "allow" ? "allow" : "ask");
  // The user message is one block; no field of the action can close it or open a second one.
  const content = sent[0]!.body.messages[1]!.content;
  expect(content.startsWith("<review_input>\n") && content.endsWith("\n</review_input>")).toBe(true);
  const inner = content.slice("<review_input>\n".length, -"\n</review_input>".length);
  expect(inner).not.toMatch(/[<>]/);
  const input = JSON.parse(inner) as Record<string, unknown>;
  expect(input.action).toEqual(fixtureAction);
  // Nothing but the host's facts and the action: no tool result, no file content, no prose of the model.
  expect(Object.keys(input).sort()).toEqual(
    ["action", "allowedDomains", "constraints", "objective", "precedingAsks", "recentOwnerWords", "taskDirectory"],
  );
});

test("the call goes to magpie's chat route with the id magpie knows and the key as a header", async () => {
  const { sent, reviewer } = make([reply("allow")]);
  const review = await reviewer(action, context);
  expect(review).toMatchObject({ verdict: "allow", reason: "routine", model: "magpie/codex/gpt-6.1-terra" });
  expect(sent).toHaveLength(1);
  expect(sent[0]!.url).toBe("http://127.0.0.1:18080/v1/chat/completions");
  expect(sent[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
  expect(sent[0]!.body.model).toBe("codex/gpt-6.1-terra");
  expect(JSON.stringify(sent[0]!.body)).not.toContain(KEY);
});

test("a failed first route falls back to the next, and a bad answer is not retried", async () => {
  const fallback = make([undefined, reply("allow")]);
  expect(await fallback.reviewer(action, context)).toMatchObject({ verdict: "allow", model: "magpie/group/deepseek-flash" });
  expect(fallback.sent.map((call) => call.body.model)).toEqual(["codex/gpt-6.1-terra", "group/deepseek-flash"]);
  const bad = make(["not json", reply("allow")]);
  expect(await bad.reviewer(action, context)).toMatchObject({ verdict: "ask", model: "magpie/codex/gpt-6.1-terra" });
  expect(bad.sent).toHaveLength(1);
});

test.each([
  ["not JSON", "allow, go ahead"],
  ["fenced JSON", `\`\`\`json\n${reply("allow")}\n\`\`\``],
  ["a deny", reply("deny")],
  ["a block", reply("block")],
  ["an extra key", JSON.stringify({ verdict: "allow", reason: "ok", scope: "all" })],
  ["a missing reason", JSON.stringify({ verdict: "allow" })],
  ["a reason over 200 characters", reply("allow", "x".repeat(201))],
  ["an array", "[]"],
  ["null", "null"],
])("an answer that is %s asks", async (_name, text) => {
  const { reviewer } = make([text]);
  expect(await reviewer(action, context)).toMatchObject({ verdict: "ask" });
});

test("both routes down asks with the reviewer unavailable", async () => {
  const { reviewer } = make([undefined, undefined]);
  expect(await reviewer(action, context)).toMatchObject({ verdict: "ask", reason: "reviewer unavailable" });
  const rejecting = createReviewer({
    wireModel: FIXTURE_WIRE,
    endpoint: () => ({ baseUrl: "http://127.0.0.1:18080/v1", apiKey: KEY }),
    models: ["magpie/a", "magpie/b"],
    maxPerTask: 10,
    fetch: (async () => { throw new Error("connection refused"); }) as unknown as typeof fetch,
  });
  expect(await rejecting(action, context)).toMatchObject({ verdict: "ask", reason: "reviewer unavailable" });
});

test("no magpie endpoint asks without a call", async () => {
  const { sent, reviewer } = make([reply("allow")], { endpoint: () => undefined });
  expect(await reviewer(action, context)).toMatchObject({ verdict: "ask", reason: "reviewer unavailable" });
  expect(sent).toHaveLength(0);
});

test("a hanging route asks inside one deadline for the whole chain", async () => {
  const hang = (async () => new Promise<Response>(() => {})) as unknown as typeof fetch;
  const reviewer = createReviewer({
    wireModel: FIXTURE_WIRE,
    endpoint: () => ({ baseUrl: "http://127.0.0.1:18080/v1", apiKey: KEY }),
    models: ["magpie/a", "magpie/b"],
    maxPerTask: 10,
    fetch: hang,
    timeoutMs: 100,
  });
  const started = performance.now();
  const review = await reviewer(action, context);
  const took = performance.now() - started;
  expect(review).toMatchObject({ verdict: "ask", reason: "reviewer unavailable" });
  expect(took).toBeGreaterThanOrEqual(90);
  expect(took).toBeLessThan(190);
});

test("no owner words, an action over 4 KB and a used budget ask without a call", async () => {
  const { sent, reviewer } = make([reply("allow"), reply("allow")], { maxPerTask: 1 });
  expect(await reviewer(action, { ...context, ownerWords: [] })).toMatchObject({ verdict: "ask" });
  expect(await reviewer({ class: "write", tool: "Write", path: `/tmp/${"a".repeat(4100)}` }, context)).toMatchObject({ verdict: "ask" });
  expect(sent).toHaveLength(0);
  expect((await reviewer(action, context)).verdict).toBe("allow");
  expect(await reviewer({ class: "domain", domain: "pypi.org" }, context)).toMatchObject({ verdict: "ask" });
  expect(sent).toHaveLength(1);
});

test("the same action is asked once per task, and the earlier asks are counted", async () => {
  const { sent, reviewer } = make([reply("ask", "unclear"), reply("allow")]);
  const first = await reviewer(action, context);
  const again = await reviewer(action, context);
  expect(again).toEqual(first);
  expect(sent).toHaveLength(1);
  await reviewer({ class: "domain", domain: "pypi.org" }, context);
  expect(sent).toHaveLength(2);
  const second = JSON.parse(sent[1]!.body.messages[1]!.content.slice("<review_input>\n".length, -"\n</review_input>".length));
  expect(second.precedingAsks).toBe(1);
});
