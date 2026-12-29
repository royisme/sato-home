// Proves createLocalModels against local loopback fake services (k-localname-1): it reads
// data[0].id from /v1/models, follows a changed id, clears to null on failure or a bad shape,
// times out in about 1 s, and answers undefined for a provider that is not local.
import { afterEach, expect, test } from "bun:test";
import { createLocalModels } from "./local-models";

type Mode = "ok" | "500" | "bad" | "hang";

const servers: { stop(force?: boolean): unknown }[] = [];
const envBefore = { cohere: process.env.HOMEAGENT_COHERE_STT_URL, breeze: process.env.HOMEAGENT_BREEZE_TTS_URL };

afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
  for (const [name, value] of [["HOMEAGENT_BREEZE_TTS_URL", envBefore.breeze], ["HOMEAGENT_COHERE_STT_URL", envBefore.cohere]] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

/** One loopback fake service whose answer the test changes; returns its origin and state. */
const service = (initial: string) => {
  const state = { id: initial, mode: "ok" as Mode };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch() {
      if (state.mode === "hang") return new Promise<Response>(() => {});
      if (state.mode === "500") return new Response("down", { status: 500 });
      if (state.mode === "bad") return Response.json({ object: "list", data: [{ object: "model" }] });
      return Response.json({ object: "list", data: [{ id: state.id, object: "model" }] });
    },
  });
  servers.push(server);
  return { state, url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
};

const pointEnv = (cohere: string, breeze: string) => {
  process.env.HOMEAGENT_COHERE_STT_URL = `${cohere}/v1/audio/transcriptions`;
  process.env.HOMEAGENT_BREEZE_TTS_URL = `${breeze}/v1/audio/speech`;
};

test("reads both services' served id, follows a new id, and answers undefined for a non-local provider", async () => {
  const cohere = service("cohere-asr-nano-zh-en-fr-q8");
  const breeze = service("breeze-tts-2-q3-q4-offloadte");
  pointEnv(cohere.url, breeze.url);
  const models = createLocalModels();
  expect(models.name("google")).toBeUndefined();
  await models.refresh();
  expect(models.name("cohere-local")).toBe("cohere-asr-nano-zh-en-fr-q8");
  expect(models.name("breeze-local")).toBe("breeze-tts-2-q3-q4-offloadte");
  cohere.state.id = "cohere-v2";
  breeze.state.id = "breeze-v2";
  await models.refresh();
  expect(models.name("cohere-local")).toBe("cohere-v2");
  expect(models.name("breeze-local")).toBe("breeze-v2");
});

test("a 500, a body without data[0].id, and a stopped service each clear the old name to null", async () => {
  const cohere = service("cohere-asr-nano-zh-en-fr-q8");
  const breeze = service("breeze-tts-2-q3-q4-offloadte");
  pointEnv(cohere.url, breeze.url);
  const models = createLocalModels();
  await models.refresh();
  expect(models.name("cohere-local")).toBe("cohere-asr-nano-zh-en-fr-q8");
  cohere.state.mode = "500";
  await models.refresh();
  expect(models.name("cohere-local")).toBeNull();
  cohere.state.mode = "ok";
  await models.refresh();
  expect(models.name("cohere-local")).toBe("cohere-asr-nano-zh-en-fr-q8");
  cohere.state.mode = "bad";
  await models.refresh();
  expect(models.name("cohere-local")).toBeNull();
  breeze.state.mode = "bad";
  await models.refresh();
  expect(models.name("breeze-local")).toBeNull();
  breeze.state.mode = "ok";
  await models.refresh();
  expect(models.name("breeze-local")).toBe("breeze-tts-2-q3-q4-offloadte");
  cohere.stop();
  await models.refresh();
  expect(models.name("cohere-local")).toBeNull();
});

test("a refresh that started earlier never overwrites the names of a newer one completing first", async () => {
  const pending: (() => void)[] = [];
  const ids = ["old-cohere", "old-breeze", "new-cohere", "new-breeze"];
  const request = Object.assign(async () => {
    const id = ids[pending.length]!;
    return new Promise<Response>((resolve) => {
      pending.push(() => resolve(Response.json({ object: "list", data: [{ id, object: "model" }] })));
    });
  }, { preconnect: fetch.preconnect });
  const models = createLocalModels({ fetch: request });
  const older = models.refresh();
  const newer = models.refresh();
  while (pending.length < 4) await Promise.resolve();
  pending[2]!();
  pending[3]!();
  await newer;
  expect(models.name("cohere-local")).toBe("new-cohere");
  expect(models.name("breeze-local")).toBe("new-breeze");
  pending[0]!();
  pending[1]!();
  await older;
  expect(models.name("cohere-local")).toBe("new-cohere");
  expect(models.name("breeze-local")).toBe("new-breeze");
});

test("a service that hangs ends refresh in about 1 s and gives null without keeping an old name", async () => {
  const cohere = service("cohere-asr-nano-zh-en-fr-q8");
  const breeze = service("breeze-tts-2-q3-q4-offloadte");
  pointEnv(cohere.url, breeze.url);
  const models = createLocalModels();
  await models.refresh();
  cohere.state.mode = "hang";
  const started = performance.now();
  await models.refresh();
  const elapsed = performance.now() - started;
  expect(elapsed).toBeGreaterThanOrEqual(800);
  expect(elapsed).toBeLessThan(2500);
  expect(models.name("cohere-local")).toBeNull();
  expect(models.name("breeze-local")).toBe("breeze-tts-2-q3-q4-offloadte");
});
