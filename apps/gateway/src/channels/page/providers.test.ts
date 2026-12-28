// Purpose: proves the owner's provider routes (k-provstore-1) list, add, change and remove pi's provider blocks through
// the one writer as the owner, refuse a body with a key while keys.page is off (403), keep the stored key on an empty
// key, read with no-store, test one block with the address and key of one reading, never answer with a key, drop a model
// id that holds the key, share one store with the brain's provider tools (k-provtools-1 revision 2), and sit behind the
// page's token. Every file is in a temporary directory; the probe's fetch is a fake.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolExecutionApi, ToolExecutionResult, ToolPark } from "@earendil-works/pi-durable";
import { api, outputText } from "../../agent/conversation-fixture";
import { createProviderTools, type ProviderHost } from "../../agent/provider-tools";
import { createPiModelsStore } from "../../config/pi-models-store";
import { defaultConfig } from "../../config/schema";
import { probeBlock } from "../../ops/provider-probes";
import { startGateway, type GatewayState, type TurnLike } from "./gateway";
import { createProvidersDoor, handleProvidersRequest, piSkipReasons } from "./providers";

const KEY = ["fixture", "route", "key", "0001"].join("-");
const KEY2 = ["fixture", "route", "key", "0002"].join("-");

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const quietClock = { now: () => 0, setTimer: () => 0, clearTimer: () => {} };

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "providers-routes-"));
  roots.push(root);
  const path = join(root, "agent", "models.json");
  mkdirSync(join(root, "agent"));
  writeFileSync(path, JSON.stringify({ providers: {
    custom: { api: "openai-completions", baseUrl: "https://llm.example.com/v1", apiKey: KEY, models: [{ id: "m1" }] },
  } }));
  const switches = { keysPage: false };
  const fetched: { url: string; init: RequestInit | undefined }[] = [];
  const stages: unknown[] = [];
  const logouts: string[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    fetched.push({ url: String(input), init });
    return new Response(JSON.stringify({ error: `bad key ${KEY}` }), { status: 401 });
  }) as unknown as typeof fetch;
  const store = createPiModelsStore({
    path, backupsDir: join(root, "backups"), config: () => defaultConfig(), skips: () => new Map(),
    logout: async (name) => { logouts.push(name); return { code: 0, output: "" }; },
    onStage: (stage, fields) => void stages.push({ stage, fields }),
  });
  const door = createProvidersDoor({
    store, keysPage: () => switches.keysPage,
    probe: (view, key, signal) => probeBlock(view, key, signal, { fetch: fetchImpl, clock: quietClock }),
  });
  const call = (method: string, route: string, body?: unknown) => {
    const url = new URL(`http://127.0.0.1:8787${route}`);
    return handleProvidersRequest(new Request(url, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), url, door);
  };
  return { path, door, call, switches, fetched, stages, logouts, file: () => readFileSync(path, "utf8"), json: () => JSON.parse(readFileSync(path, "utf8")) };
}

test("a read lists the views with their users and keys.page, no-store, and holds no key", async () => {
  const f = fixture();
  const answer = await f.call("GET", "/api/providers");
  expect(answer.headers.get("cache-control")).toBe("no-store");
  const text = await answer.text();
  expect(text).not.toContain(KEY);
  const body = JSON.parse(text);
  expect(body.keysPage).toBe(false);
  expect(body.providers.map((one: { name: string; key: string; users: string[] }) => [one.name, one.key, one.users])).toEqual([["custom", "set", []]]);
  expect(typeof body.version).toBe("string");
});

test("while keys.page is off a body with a key field is refused 403 and nothing is written; on, a key is taken and an empty one keeps the stored", async () => {
  const f = fixture();
  const before = f.file();
  const { version } = await (await f.call("GET", "/api/providers")).json();
  for (const [method, route] of [["POST", "/api/providers"], ["PUT", "/api/providers/custom"]] as const) {
    const answer = await f.call(method, route, { name: "fresh", api: "openai-completions", baseUrl: "https://llm.example.com/v1", models: [], key: "", version });
    expect(answer.status).toBe(403);
    expect(await answer.text()).toBe("keys.page is off");
  }
  expect(f.file()).toBe(before);
  f.switches.keysPage = true;
  const empty = await f.call("PUT", "/api/providers/custom", { api: "openai-completions", baseUrl: "https://llm.example.com/v1", models: [{ id: "m1" }, { id: "m2" }], key: "", version });
  expect(empty.status).toBe(200);
  const saved = await empty.json();
  expect(f.json().providers.custom.apiKey).toBe(KEY);
  const given = await f.call("PUT", "/api/providers/custom", { api: "openai-completions", baseUrl: "https://llm.example.com/v1", models: [{ id: "m1" }], key: KEY2, version: saved.version });
  expect(given.status).toBe(200);
  expect(await given.text()).not.toContain(KEY2);
  expect(f.json().providers.custom.apiKey).toBe(KEY2);
  expect(JSON.stringify(f.stages)).not.toContain(KEY2);
});

test("add, change and remove go through the writer as the owner: 201, 404, 409 with the version now, 400, and a remove", async () => {
  const f = fixture();
  const { version } = await (await f.call("GET", "/api/providers")).json();
  const added = await f.call("POST", "/api/providers", { name: "fresh", api: "anthropic-messages", baseUrl: "https://fresh.example.com", models: [{ id: "x" }], version });
  expect(added.status).toBe(201);
  const now = (await added.json()).version;
  expect((await f.call("POST", "/api/providers", { name: "fresh", api: "anthropic-messages", baseUrl: "https://fresh.example.com", models: [], version: now })).status).toBe(400);
  expect((await f.call("PUT", "/api/providers/nobody", { api: "anthropic-messages", baseUrl: "https://x.example.com", models: [], version: now })).status).toBe(404);
  const stale = await f.call("PUT", "/api/providers/fresh", { api: "anthropic-messages", baseUrl: "https://fresh.example.com", models: [], version });
  expect(stale.status).toBe(409);
  expect(await stale.json()).toEqual({ version: now });
  expect((await f.call("PUT", "/api/providers/fresh", { api: "anthropic-messages", baseUrl: "https://fresh.example.com", models: "x", version: now })).status).toBe(400);
  expect((await f.call("DELETE", "/api/providers/fresh")).status).toBe(400);
  const moved = await f.call("PUT", "/api/providers/custom", { api: "openai-completions", baseUrl: "https://moved.example.com/v1", models: [{ id: "m1" }], version: now });
  expect(moved.status).toBe(200);
  expect(await moved.json()).toMatchObject({ keyDropped: true });
  const after = (await f.call("GET", "/api/providers").then((answer) => answer.json())).version;
  expect((await f.call("DELETE", `/api/providers/fresh?version=${after}`)).status).toBe(200);
  expect(Object.keys(f.json().providers)).toEqual(["custom"]);
  expect(f.logouts).toEqual(["custom", "fresh"]);
  expect(JSON.stringify(f.stages)).toContain('"by":"owner"');
});

test("a 200 model list that echoes the key in an id gives the other ids and not that one", async () => {
  // The endpoint receives the key in a header and may echo it in a model id; the answer reaches the page's token holder.
  const root = mkdtempSync(join(tmpdir(), "providers-echo-"));
  roots.push(root);
  const path = join(root, "models.json");
  writeFileSync(path, JSON.stringify({ providers: {
    custom: { api: "openai-completions", baseUrl: "https://llm.example.com/v1", apiKey: KEY, models: [{ id: "m1" }] },
  } }));
  const fetchImpl = (async () => new Response(JSON.stringify({ data: [{ id: "m1" }, { id: `echo-${KEY}` }, { id: "m2" }] }), { status: 200 })) as unknown as typeof fetch;
  const store = createPiModelsStore({
    path, backupsDir: join(root, "backups"), config: () => defaultConfig(), skips: () => new Map(),
    logout: async () => ({ code: 0, output: "" }), onStage: () => {},
  });
  const door = createProvidersDoor({
    store, keysPage: () => false, probe: (view, key, signal) => probeBlock(view, key, signal, { fetch: fetchImpl, clock: quietClock }),
  });
  const url = new URL("http://127.0.0.1:8787/api/providers/custom/test");
  const text = await (await handleProvidersRequest(new Request(url, { method: "POST" }), url, door)).text();
  expect(JSON.parse(text)).toEqual({ ok: true, status: 200, models: ["m1", "m2"] });
  expect(text).not.toContain(KEY);
});

test("a test reads the block's model list with its stored key, and the answer never holds the key", async () => {
  const f = fixture();
  const answer = await f.call("POST", "/api/providers/custom/test");
  expect(answer.headers.get("cache-control")).toBe("no-store");
  const text = await answer.text();
  expect(text).not.toContain(KEY);
  expect(JSON.parse(text)).toEqual({ ok: false, status: 401, models: [], error: "the endpoint answered 401" });
  expect(f.fetched.map((call) => [call.url, call.init?.headers])).toEqual([["https://llm.example.com/v1/models", { Authorization: `Bearer ${KEY}` }]]);
  expect((await f.call("POST", "/api/providers/nobody/test")).status).toBe(404);
});

test("an azure block with a key and headers is not tested: the fetch is never called and the answer is the reader's reason", async () => {
  // pi sends an azure block to the resource of its environment, not to the file's URL; the reader skips it for headers.
  const root = mkdtempSync(join(tmpdir(), "providers-azure-"));
  roots.push(root);
  const path = join(root, "models.json");
  writeFileSync(path, JSON.stringify({ providers: {
    azure: { apiKey: KEY, headers: { "x-extra": KEY2 }, baseUrl: "https://file.example.com/openai/v1", models: [{ id: "gpt-x" }] },
  } }));
  const fetched: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    fetched.push(String(input));
    return new Response("{}");
  }) as unknown as typeof fetch;
  const store = createPiModelsStore({
    path, backupsDir: join(root, "backups"), config: () => defaultConfig(), skips: piSkipReasons,
    logout: async () => { throw new Error("pi must not run"); }, onStage: () => {},
  });
  const door = createProvidersDoor({
    store, keysPage: () => false, probe: (view, key, signal) => probeBlock(view, key, signal, { fetch: fetchImpl, clock: quietClock }),
  });
  const url = new URL("http://127.0.0.1:8787/api/providers/azure/test");
  const text = await (await handleProvidersRequest(new Request(url, { method: "POST" }), url, door)).text();
  expect(text).not.toContain(KEY);
  expect(JSON.parse(text)).toEqual({ ok: false, status: 0, models: [], error: "the gateway does not call this provider" });
  expect(fetched).toEqual([]);
});

test("a custom block saved with a key and no models yet is tested: one call to its own /models with the real reader's skips", async () => {
  // The reader says `api openai-completions` for a block with no models; the Test button exists to read that list.
  const root = mkdtempSync(join(tmpdir(), "providers-empty-"));
  roots.push(root);
  const path = join(root, "models.json");
  const fetched: { url: string; init: RequestInit | undefined }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    fetched.push({ url: String(input), init });
    return new Response(JSON.stringify({ data: [{ id: "m1" }] }));
  }) as unknown as typeof fetch;
  const store = createPiModelsStore({
    path, backupsDir: join(root, "backups"), config: () => defaultConfig(), skips: piSkipReasons,
    logout: async () => ({ code: 0, output: "" }), onStage: () => {},
  });
  const saved = await store.save({ name: "fresh", api: "openai-completions", baseUrl: "https://llm.example.com/v1", models: [], key: KEY }, store.read().version, "owner");
  expect(saved).toMatchObject({ ok: true });
  expect(store.read().blocks.find((view) => view.name === "fresh")?.skip).toBe("api openai-completions");
  const door = createProvidersDoor({
    store, keysPage: () => false, probe: (view, key, signal) => probeBlock(view, key, signal, { fetch: fetchImpl, clock: quietClock }),
  });
  const url = new URL("http://127.0.0.1:8787/api/providers/fresh/test");
  const text = await (await handleProvidersRequest(new Request(url, { method: "POST" }), url, door)).text();
  expect(text).not.toContain(KEY);
  expect(JSON.parse(text)).toEqual({ ok: true, status: 200, models: ["m1"] });
  expect(fetched.map((call) => [call.url, call.init?.headers])).toEqual([["https://llm.example.com/v1/models", { Authorization: `Bearer ${KEY}` }]]);
});

test("the page's door and the agent's provider tools share one store: a held owner write answers the agent busy, and a held agent write makes the page's save wait and go stale", async () => {
  // The page write and the agent write over one store (k-provtools-1 revision 2): one lane, so the agent's save never
  // commits between the page's logout and its rename.
  const root = mkdtempSync(join(tmpdir(), "providers-shared-"));
  roots.push(root);
  const path = join(root, "agent", "models.json");
  mkdirSync(join(root, "agent"));
  writeFileSync(path, JSON.stringify({ providers: {
    custom: { api: "openai-completions", baseUrl: "https://llm.example.com/v1", apiKey: KEY, models: [{ id: "m1" }] },
    spare: { api: "openai-completions", baseUrl: "https://spare.example.com/v1", apiKey: KEY2, models: [{ id: "s1" }] },
  } }));
  let hold: Promise<void> | undefined;
  let release = () => {};
  const logouts: string[] = [];
  const stages: { stage: string; fields: Record<string, unknown> }[] = [];
  const store = createPiModelsStore({
    path, backupsDir: join(root, "backups"), config: () => defaultConfig(), skips: () => new Map(),
    logout: async (name) => { logouts.push(name); if (hold !== undefined) await hold; return { code: 0, output: "" }; },
    onStage: (stage, fields) => void stages.push({ stage, fields: fields ?? {} }),
  });
  const door = createProvidersDoor({ store, keysPage: () => true, probe: async () => ({ ok: true, status: 200, models: [] }) });
  const host: ProviderHost = { store, keys: () => ({ page: true, telegram: false }), probe: async () => ({ ok: true, status: 200, models: [] }) };
  const tools = createProviderTools(() => host);
  const call = (method: string, route: string, body?: unknown) => {
    const url = new URL(`http://127.0.0.1:8787${route}`);
    return handleProvidersRequest(new Request(url, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), url, door);
  };
  const agent = async (name: string, args: Record<string, unknown>) =>
    outputText(await (tools.find((tool) => tool.name === name) as unknown as {
      execute(args: object, api: ToolExecutionApi, context: typeof BACKGROUND_CONTEXT): Promise<ToolExecutionResult | ToolPark>;
    }).execute(args, api("call-1"), BACKGROUND_CONTEXT));
  const bytes = () => readFileSync(path, "utf8");
  // Lets the queued write reach its `pi auth logout` before the test looks.
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

  // (1) The page's save of custom moves its address, so it is held in pi's logout; the agent's save answers busy.
  const version = store.read().version;
  const before = bytes();
  hold = new Promise<void>((resolve) => { release = resolve; });
  const pageSave = call("PUT", "/api/providers/custom", { api: "openai-completions", baseUrl: "https://moved.example.com/v1", models: [{ id: "m1" }], version });
  await settle();
  expect(logouts).toEqual(["custom"]);
  const busy = await agent("provider_save", { name: "fresh", api: "openai-completions", baseUrl: "https://fresh.example.com/v1", models: [{ id: "f1" }], version });
  expect(busy).toBe("busy: another write of models.json is running; nothing was written");
  expect(bytes()).toBe(before);
  expect(stages.filter((line) => line.fields.by === "agent")).toEqual([
    { stage: "provider_store", fields: { op: "save", by: "agent", ok: false, reason: "another write of models.json is running; nothing was written" } },
  ]);
  release();
  expect((await pageSave).status).toBe(200);

  // (2) The agent's move of spare is held in pi's logout; the page's save waits, then is refused with the version now.
  hold = undefined;
  const current = store.read().version;
  const held = bytes();
  hold = new Promise<void>((resolve) => { release = resolve; });
  const agentMove = agent("provider_save", { name: "spare", api: "openai-completions", baseUrl: "https://spare2.example.com/v1", models: [{ id: "s1" }], version: current });
  const pageStale = call("PUT", "/api/providers/custom", { api: "openai-completions", baseUrl: "https://moved.example.com/v1", models: [{ id: "m1" }], version: current });
  await settle();
  expect(logouts).toEqual(["custom", "spare"]);
  // The page's write has not committed: it waits behind the agent's write.
  expect(bytes()).toBe(held);
  release();
  const saved = await agentMove;
  const committed = store.read().version;
  // The agent's move committed, with its key dropped as the address moved: it was not stale.
  expect(saved).toBe(`saved, version ${committed}; the stored key was dropped, because the address moved`);
  const answer = await pageStale;
  expect(answer.status).toBe(409);
  expect(await answer.json()).toEqual({ version: committed });
});

const EMPTY_STATE: GatewayState = {
  voice: "IDLE",
  tasks: [],
  requests: [],
  notifications: [],
  oralApproval: null,
  history: { day: "2026-12-03", timeZone: "UTC", approvals: [], tasks: [] },
  notes: null,
};

test("the page server answers the provider routes only with the page's token", async () => {
  // Purpose: prove the provider routes sit behind the checks `/api/bots` uses.
  const f = fixture();
  const before = f.file();
  const gateway = startGateway({
    port: 0,
    providers: f.door,
    createTurn: (): TurnLike => ({ onFrame: () => {}, onPlaybackAck: () => {}, onDisconnect: () => {}, stopReply: () => {} }),
    state: async () => EMPTY_STATE,
    onClientState: () => {},
    onNotificationAck: () => {},
  });
  try {
    const base = `http://127.0.0.1:${gateway.port}`;
    for (const [method, route] of [["GET", "/api/providers"], ["POST", "/api/providers"], ["PUT", "/api/providers/custom"], ["DELETE", "/api/providers/custom"], ["POST", "/api/providers/custom/test"]] as const) {
      const answer = await fetch(`${base}${route}`, { method });
      expect(answer.status).toBe(403);
      expect(await answer.text()).toBe("token required");
    }
    expect(f.fetched).toEqual([]);
    expect(f.file()).toBe(before);
  } finally {
    await gateway.stop();
  }
});
