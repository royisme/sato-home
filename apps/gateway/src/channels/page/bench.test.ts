// k-bench-1: drive the protected Workbench HTTP routes without a listener, using the faux provider and temporary SQLite.
import { afterEach, expect, spyOn, test } from "bun:test";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxThinking } from "@earendil-works/pi-ai/providers/faux";
import { storeRig } from "../../../test/model-store-rig";
import { createProviderKeys } from "../../agent/provider-keys";
import { openDb } from "../../db/open";
import { createBench } from "../../ops/bench-run";
import type { BenchBatch, BenchRequest } from "../../ops/bench-store";
import { startGateway, tokenInPage } from "./gateway";

const BASE = "http://127.0.0.1:3000";
const PATH = "/api/bench/batches";
const KEY = "fixture-provider-value";
const SHARED = "fixture-shared-value";
const ROTATED = "rotated-fixture-value";
const CODE = "rows = sorted(d, key=itemgetter(1)) 12345678-aaaa-bbbb-cccc-012345678901";
const BODY: BenchRequest = { prompt: "test", models: [{ provider: "one", model: "m1", thinking: "off" }], repeats: 1 };
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

function checkSafe(text: string) {
  expect(text).not.toContain(KEY);
  expect(text).not.toContain(SHARED);
  expect(text).not.toContain(ROTATED);
  expect(text).not.toContain("private thinking");
  expect(text).not.toContain('"cost"');
}

async function rig() {
  const settings = storeRig();
  cleanup.push(settings.clean);
  const dir = settings.env.HOMEAGENT_HOME;
  const db = await openDb(join(dir, "test.sqlite"));
  cleanup.push(db.close);
  const models = createModels();
  const one = fauxProvider({ provider: "one", models: [{ id: "m1" }, { id: "m2" }], tokenSize: { min: 1, max: 1 } });
  const two = fauxProvider({ provider: "two", models: [{ id: "m1" }] });
  models.setProvider(one.provider);
  models.setProvider(two.provider);
  const local = fauxProvider({ provider: "lm-studio", models: [{ id: "lm-studio" }] });
  models.setProvider(local.provider);
  const path = join(dir, "models.json");
  const setKey = (key: string) => writeFileSync(path, JSON.stringify({ providers: {
    one: { api: "openai-completions", baseUrl: "https://faux.example", apiKey: key, models: [{ id: "m1" }] },
    two: { apiKey: "local" },
    "lm-studio": { apiKey: "lm-studio" },
  } }), { mode: 0o600 });
  setKey(KEY);
  const piKeys = createProviderKeys(path);
  const bench = createBench({ database: db.database, models, promptDir: dir, secretValues: () => [SHARED, ...piKeys()] });

  // Capture the real dispatch callback before it binds a port. The routes need only port and requestIP from Bun.Server.
  let captured: unknown;
  const listener = spyOn(Bun, "serve").mockImplementation((options) => {
    captured = options.fetch;
    throw new Error("no listener");
  });
  try {
    expect(() => startGateway({ port: 0, webuiDist: join(dir, "no-bundle"),
      models: { choice: settings.choice, defaultSearchModel: "unused", hasKey: () => false,
        reviewer: () => settings.read().reviewer, bench },
      createTurn: () => { throw new Error("unexpected Turn"); }, state: async () => { throw new Error("unexpected state"); },
      onClientState() {}, onNotificationAck() {},
    })).toThrow("no listener");
  } finally {
    listener.mockRestore();
  }
  type Fetch = (request: Request, server: { port: number; requestIP(): { address: string } }) => Response | Promise<Response>;
  const fetch = captured as Fetch;
  const dispatch = async (path: string, method = "GET", body?: string, headers: Record<string, string> = {}) =>
    fetch(new Request(BASE + path, { method, body, headers: { host: "127.0.0.1:3000", ...headers } }),
      { port: 3000, requestIP: () => ({ address: "127.0.0.1" }) });
  const token = tokenInPage(await (await dispatch("/voice/")).text());
  expect(token).toBeDefined();
  const call = async (method: string, path = "", body?: unknown, headers?: Record<string, string>) => {
    const raw = typeof body === "string" ? body : JSON.stringify(body);
    const response = await dispatch(`${PATH}${path}?token=${token}`, method, raw, headers);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const text = await response.text();
    checkSafe(text);
    return { status: response.status, text };
  };
  const start = async (body: BenchRequest = BODY) => {
    const result = await call("POST", "", body);
    expect(result.status).toBe(201);
    return JSON.parse(result.text) as BenchBatch;
  };
  const get = async (id: string) => {
    const result = await call("GET", `/${id}`);
    expect(result.status).toBe(200);
    return JSON.parse(result.text) as BenchBatch;
  };
  const ended = async (id: string) => {
    for (let tries = 0; tries < 500; tries++) {
      const read = await get(id);
      if (read.status !== "running") return read;
      await Bun.sleep(1);
    }
    throw new Error("faux batch did not end");
  };
  return { call, dispatch, start, get, ended, dir, database: db.database, one, two, local, setKey };
}

test("every batch path requires the page token, an allowed Host and an allowed Origin", async () => {
  const h = await rig();
  for (const [method, path] of [["POST", ""], ["GET", ""], ["GET", "/x"], ["POST", "/x/stop"], ["DELETE", "/x"]] as const) {
    const response = await h.dispatch(PATH + path, method);
    expect(response.status).toBe(403);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect((await h.call(method, path, undefined, { origin: "https://foreign.example" })).status).toBe(403);
    expect((await h.call(method, path, undefined, { host: "foreign.example" })).status).toBe(403);
  }
  expect(h.one.state.callCount).toBe(0);
});

test("bad bodies and oversized UTF-8 requests are refused before any run", async () => {
  const h = await rig();
  for (const body of ["{", [], { ...BODY, prompt: "  " }, { ...BODY, models: [] }, { ...BODY, repeats: 0 },
    { ...BODY, repeats: 1.5 }, { ...BODY, maxTokens: -1 }, { ...BODY, system: 1 }, { ...BODY, apiKey: KEY },
    { ...BODY, models: [{ ...BODY.models[0], thinking: "extreme" }] },
    { ...BODY, models: [{ ...BODY.models[0], baseUrl: "https://foreign.example" }] }]) {
    expect((await h.call("POST", "", body)).status).toBe(400);
  }
  expect((await h.call("POST", "", BODY, { "content-length": String(4 * 1024 * 1024 + 1) })).status).toBe(413);
  expect((await h.call("POST", "", { ...BODY, prompt: "界".repeat(1400000) })).status).toBe(413);
  expect((await h.call("GET")).text).toBe("[]");
});

test("whole code and IDs survive, keys never reach any route, row, prompt record or snapshot, and there is no journal or search entry", async () => {
  const h = await rig();
  const prefix = "😀".repeat(200);
  const prompt = `${prefix}${CODE} ${KEY}`;
  const system = `system ${KEY} ${SHARED}`;
  h.one.setResponses([
    (context) => {
      expect(context.messages.map((message) => message.content)).toEqual([system, prompt]);
      h.setKey(ROTATED);
      return fauxAssistantMessage([fauxThinking("private thinking"), fauxText(`${CODE} ${KEY} ${SHARED} ${ROTATED}`)]);
    },
    fauxAssistantMessage([], { stopReason: "error", errorMessage: `failed ${KEY} ${SHARED} token=abcdefghijkl` }),
  ]);
  const first = await h.start({ ...BODY, prompt, system, repeats: 2 });
  expect(first.request.system).toBe("system [secret] [secret]");
  const batch = await h.ended(first.id);
  expect(batch.runs[0]?.answer).toBe(`${CODE} [secret] [secret] [secret]`);
  expect(batch.runs[1]).toMatchObject({ status: "error", stopReason: "error", error: "failed [secret] [secret] [secret]" });
  expect(batch.request.prompt).toBe(`${prefix}${CODE} [secret]`);
  expect(batch.status).toBe("finished");
  const second = await h.start({ ...BODY, models: [{ provider: "one", model: "missing", thinking: "off" }] });
  await h.ended(second.id);
  const list = JSON.parse((await h.call("GET")).text) as BenchBatch[];
  expect(list.map((entry) => entry.id)).toEqual([second.id, first.id]);
  expect(list[1]?.request.prompt).toBe(prefix);
  expect(list[1]?.runs[0]?.textPieces).toBe(batch.runs[0]?.textPieces);
  expect(list[1]?.runs[0]).not.toHaveProperty("answer");
  expect(list[1]?.runs[1]).not.toHaveProperty("answer");
  const rows = await h.database.all("SELECT * FROM ha_bench");
  checkSafe(JSON.stringify(rows));
  expect(await h.database.all("SELECT * FROM ha_events")).toEqual([]);
  expect(await h.database.all("SELECT * FROM ha_search_doc")).toEqual([]);
  const files = (subdir: string) => readdirSync(join(h.dir, subdir)).map((name) => readFileSync(join(h.dir, subdir, name), "utf8")).join("\n");
  const logs = files("logs");
  checkSafe(logs);
  const prompts = readdirSync(join(h.dir, "prompts"));
  expect(prompts).toContain("latest-bench.md");
  expect(prompts.some((name) => name.endsWith(".md") && !name.startsWith("latest-"))).toBe(true);
  checkSafe(files("prompts"));
  expect(logs.match(/"kind":"bench"/g)).toHaveLength(2);
  expect((await h.call("DELETE", `/${first.id}`)).status).toBe(204);
  expect((await h.call("GET", `/${first.id}`)).status).toBe(404);
  expect((await h.call("DELETE", `/${first.id}`)).status).toBe(404);
});

test("short placeholder keys leave ordinary text alone and provider and model names are never replaced", async () => {
  const h = await rig();
  h.local.setResponses([fauxAssistantMessage("local answer")]);
  const batch = await h.start({ ...BODY, prompt: "local prompt", system: "local system",
    models: [{ provider: "lm-studio", model: "lm-studio", thinking: "off" }] });
  const saved = await h.ended(batch.id);
  expect(saved.request).toMatchObject({ prompt: "local prompt", system: "local system" });
  expect(saved.request.models[0]).toMatchObject({ provider: "lm-studio", model: "lm-studio" });
  expect(saved.runs[0]).toMatchObject({ provider: "lm-studio", model: "lm-studio", answer: "local answer" });
  const log = readdirSync(join(h.dir, "logs"))[0]!;
  expect(readFileSync(join(h.dir, "logs", log), "utf8")).toContain('"model":"lm-studio/lm-studio"');
});

test("simultaneous starts take exactly one batch slot", async () => {
  const h = await rig();
  const release = Promise.withResolvers<void>();
  h.one.setResponses([async () => { await release.promise; return fauxAssistantMessage("done"); }]);
  const results = await Promise.all([h.call("POST", "", BODY), h.call("POST", "", BODY)]);
  release.resolve();
  expect(results.map((result) => result.status).sort()).toEqual([201, 409]);
  const batch = JSON.parse(results.find((result) => result.status === 201)!.text) as BenchBatch;
  await h.ended(batch.id);
  expect(h.one.state.callCount).toBe(1);
});

test("providers overlap, same-provider runs wait, stop keeps completed runs and aborts the rest", async () => {
  const h = await rig();
  const seen = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const waiting = Promise.withResolvers<void>();
  const both = Promise.withResolvers<void>();
  h.one.setResponses([async () => {
    seen.resolve();
    await release.promise;
    return fauxAssistantMessage("finished answer");
  }, async (_context, options) => {
    waiting.resolve();
    await new Promise<void>((resolve) => options!.signal!.addEventListener("abort", () => resolve(), { once: true }));
    return fauxAssistantMessage("cancelled");
  }]);
  h.two.setResponses([async (_context, options) => {
    both.resolve();
    await new Promise<void>((resolve) => options!.signal!.addEventListener("abort", () => resolve(), { once: true }));
    return fauxAssistantMessage("cancelled");
  }]);
  const batch = await h.start({ ...BODY, models: [...BODY.models, { provider: "one", model: "m2", thinking: "low" },
    { provider: "two", model: "m1", thinking: "off" }], repeats: 2 });
  await Promise.all([seen.promise, both.promise]);
  expect(h.one.state.callCount).toBe(1);
  expect(h.two.state.callCount).toBe(1);
  expect((await h.call("POST", "", BODY)).status).toBe(409);
  expect((await h.call("DELETE", `/${batch.id}`)).status).toBe(409);
  expect((await h.get(batch.id)).status).toBe("running");
  release.resolve();
  await waiting.promise;
  expect((await h.get(batch.id)).runs[0]?.answer).toBe("finished answer");
  expect((await h.call("POST", `/${batch.id}/stop`)).status).toBe(202);
  const stopped = await h.ended(batch.id);
  expect(stopped.status).toBe("stopped");
  expect(stopped.endedAt).toBeNumber();
  expect(stopped.runs.map((run) => run.status)).toEqual(["finished", "stopped", "stopped"]);
  expect(stopped.runs[0]?.answer).toBe("finished answer");
  expect(h.one.state.callCount).toBe(2);
  expect(h.two.state.callCount).toBe(1);
  expect((await h.call("DELETE", `/${batch.id}`)).status).toBe(204);
});

test("a restart leaves an unended row stopped and deletable", async () => {
  const h = await rig();
  await h.database.run("INSERT INTO ha_bench (id, at, request, runs) VALUES ('old', 1, ?, '[]')", JSON.stringify(BODY));
  expect((await h.get("old")).status).toBe("stopped");
  expect((await h.call("GET")).text).toContain('"status":"stopped"');
  expect((await h.call("DELETE", "/old")).status).toBe(204);
});
