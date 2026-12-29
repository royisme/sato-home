// k-models-control-1: `GET /api/models` shows every layer, the thinking levels, the web search setting and the
// read-only reviewer chain; `PUT /api/models` switches each target through the holder into the real config store,
// refuses the reviewer and unknown targets with 400, leaks no key, and sits behind the page's token and Origin checks.
// A temporary HOMEAGENT_HOME and a real gateway on port 0; no model, no network, no mock.module. Caller: `bun test`.
import { afterEach, expect, test } from "bun:test";
import { storeRig } from "../../../test/model-store-rig";
import { saveConfig } from "../../config/store";
import { startGateway, tokenInPage, type GatewayState } from "./gateway";
import { handleModelsRequest, type ModelsDoor } from "./models";

const SECRET = "tvly-secret-value-0123456789";
const BASE = "http://127.0.0.1:3000";
const EMPTY_STATE: GatewayState = {
  voice: "IDLE", tasks: [], requests: [], notifications: [],
  oralApproval: null, history: { day: "2026-12-27", timeZone: "UTC", approvals: [], tasks: [] }, notes: null,
};

const rigs: ReturnType<typeof storeRig>[] = [];
afterEach(() => { for (const made of rigs.splice(0)) made.clean(); });

function rig(options: Parameters<typeof storeRig>[0] = {}) {
  const t = storeRig(options);
  rigs.push(t);
  const keys: Record<string, string> = { TAVILY_API_KEY: SECRET };
  const door: ModelsDoor = {
    choice: t.choice, defaultSearchModel: "gemini-3.5-flash-lite", hasKey: (key) => keys[key] !== undefined,
    reviewer: () => t.read().reviewer,
  };
  const call = async (method: string, body?: unknown) => {
    const url = new URL(`${BASE}/api/models`);
    const response = await handleModelsRequest(new Request(url, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), url, door);
    return { status: response.status, cache: response.headers.get("cache-control"), body: await response.json().catch(() => null) as Record<string, any> };
  };
  return { t, door, call };
}

test("GET shows every layer, off in the judge list, the configured engines and the reviewer chain, with no key", async () => {
  const { call, t } = rig();
  const got = await call("GET");
  expect(got.status).toBe(200);
  expect(got.cache).toBe("no-store");
  const body = got.body;
  expect(body.controller).toMatchObject({ provider: "google", model: "gemini-3.5-flash-lite", thinking: "minimal" });
  expect(body.controller.options).toEqual(["google/gemini-3.5-flash-lite", "google/gemini-3.5-flash"]);
  expect(body.self).toEqual({ model: null, thinking: "minimal", options: ["google/gemini-3.5-flash-lite", "google/gemini-3.5-flash"] });
  expect(body.mouth.enabled).toBe(true);
  expect(body.judge.options[0]).toBe("off");
  expect(body.task).toMatchObject({ kind: "pi", model: "magpie/group/deepseek-flash", editable: true });
  expect(body.stt.options).toContain(`${body.stt.provider}/${body.stt.model}`);
  expect(body.webSearch).toMatchObject({ engine: "auto", model: "", defaultModel: "gemini-3.5-flash-lite", configuredEngines: ["tavily"] });
  expect(body.webSearch.engines).toEqual(["auto", "tavily", "brave", "exa", "gemini"]);
  expect(body.reviewer).toEqual({ models: t.read().reviewer.models, maxPerTask: t.read().reviewer.maxPerTask });
  expect(body.thinkingLevels).toEqual(["off", "minimal", "low", "medium", "high"]);
  expect(JSON.stringify(body)).not.toContain(SECRET);
});

test("PUT switches every target and answers the fresh snapshot", async () => {
  const { call, t } = rig();
  const put = (body: unknown) => call("PUT", body);
  const ok = async (body: unknown) => { const got = await put(body); expect(got.status).toBe(200); expect(got.cache).toBe("no-store"); return got.body; };

  expect((await ok({ target: "controller", model: "google/gemini-3.5-flash" })).result).toBe("switched");
  expect(t.read().controller.llm.model).toBe("gemini-3.5-flash");
  const self = await ok({ target: "self", model: "google/gemini-3.5-flash-lite" });
  expect(self.models.self.model).toBe("google/gemini-3.5-flash-lite");
  expect((await ok({ target: "self", model: null })).models.self.model).toBeNull();
  expect(t.read().controller.strong).toBeUndefined();
  expect((await ok({ target: "mouth", model: "google/gemini-3.5-flash" })).result).toBe("switched");
  expect((await ok({ target: "mouth_enabled", enabled: false })).models.mouth.enabled).toBe(false);
  expect((await ok({ target: "thinking", layer: "mouth", level: "high" })).models.mouth.thinking).toBe("high");
  expect((await ok({ target: "thinking", layer: "controller", level: "low" })).models.controller.thinking).toBe("low");
  expect((await ok({ target: "judge", model: "off" })).models.judge.model).toBe("off");
  expect((await ok({ target: "task", model: "magpie/auto/gpt-6.1-sol" })).models.task.model).toBe("magpie/auto/gpt-6.1-sol");
  const vision = t.choice.roleChoices("vision").find((id) => id !== t.choice.roleModel("vision"))!;
  expect((await ok({ target: "vision", model: vision })).models.vision.model).toBe(vision);
  const stt = t.choice.sttChoices().find((item) => item.model !== t.choice.voice().stt.model)!;
  expect((await ok({ target: "stt", model: `${stt.provider}/${stt.model}` })).models.stt.model).toBe(stt.model);
  expect((await ok({ target: "tts", model: "fish/s2.1-pro-free" })).result).toBe("same");
  const search = await ok({ target: "web_search", engine: "brave", model: "gemini-3.5-flash" });
  expect(search.models.webSearch).toMatchObject({ engine: "brave", model: "gemini-3.5-flash" });
  expect(t.read().webSearch.engine).toBe("brave");
});

test("PUT refuses the reviewer, unknown targets, unlisted models and bad bodies with a reason, and changes nothing", async () => {
  const { call, t } = rig();
  const before = JSON.stringify(t.read());
  for (const body of [
    { target: "reviewer", models: ["magpie/x"] },
    { target: "nope" },
    { target: "controller", model: "google/not-listed" },
    { target: "controller", model: "no-slash" },
    { target: "thinking", layer: "reviewer", level: "low" },
    { target: "thinking", layer: "controller", level: "extreme" },
    { target: "web_search", engine: "bing" },
    { target: "judge", model: "not/listed" },
  ]) {
    const got = await call("PUT", body);
    expect(got.status).toBe(400);
    expect(typeof got.body.error).toBe("string");
  }
  const url = new URL(`${BASE}/api/models`);
  expect((await handleModelsRequest(new Request(url, { method: "PUT", body: "{" }), url, rig().door)).status).toBe(400);
  expect((await handleModelsRequest(new Request(url, { method: "PUT", body: "x".repeat(17 * 1024) }), url, rig().door)).status).toBe(413);
  expect((await handleModelsRequest(new Request(url, { method: "DELETE" }), url, rig().door)).status).toBe(405);
  expect(JSON.stringify(t.read())).toBe(before);
});

test("GET shows loaded model names for local picks, null when absent, and no loaded field for a cloud pick (k-localname-1)", async () => {
  let refreshes = 0;
  const names = new Map<string, string | null>([
    ["cohere-local", "cohere-asr-nano-zh-en-fr-q8"],
    ["breeze-local", null],
  ]);
  const { call, t } = rig({
    localModels: {
      refresh: async () => { refreshes += 1; },
      name: (provider) => (provider === "cohere-local" || provider === "breeze-local") ? names.get(provider) ?? null : undefined,
    },
  });
  saveConfig({ voice: {
    stt: { provider: "cohere-local", model: "cohere-local" },
    tts: { provider: "breeze-local", model: "breeze-local" },
  } }, t.env);
  const local = await call("GET");
  expect(local.status).toBe(200);
  expect(refreshes).toBe(1);
  expect(local.body.stt).toMatchObject({ provider: "cohere-local", model: "cohere-local", loaded: "cohere-asr-nano-zh-en-fr-q8" });
  expect(local.body.tts).toMatchObject({ provider: "breeze-local", model: "breeze-local", loaded: null });
  expect(local.body.stt.options).toContain("cohere-local/cohere-local");
  const cloud = await rig().call("GET");
  expect(cloud.body.stt).not.toHaveProperty("loaded");
  expect(cloud.body.tts).not.toHaveProperty("loaded");
});

test("auth parity: no token or a foreign Origin is refused with 403; the page's token reads and writes", async () => {
  const { door, t } = rig();
  const gateway = startGateway({
    port: 0, models: door,
    createTurn: () => { throw new Error("HTTP must not create a Turn"); },
    state: async () => EMPTY_STATE, onClientState() {}, onNotificationAck() {},
  });
  try {
    const base = `http://127.0.0.1:${gateway.port}`;
    const token = tokenInPage(await (await fetch(`${base}/`)).text())!;
    expect((await fetch(`${base}/api/models`)).status).toBe(403);
    expect((await fetch(`${base}/api/models?token=${token}`, { headers: { origin: "http://evil.example" } })).status).toBe(403);
    const put = (headers: Record<string, string>) => fetch(`${base}/api/models?token=${token}`, {
      method: "PUT", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ target: "judge", model: "off" }),
    });
    expect((await put({ origin: "http://evil.example" })).status).toBe(403);
    expect(t.read().controller.judge.model).not.toBe("off");
    const read = await fetch(`${base}/api/models?token=${token}`);
    expect(read.status).toBe(200);
    expect((await read.json()).controller.model).toBe("gemini-3.5-flash-lite");
    expect((await put({})).status).toBe(200);
    expect(t.read().controller.judge.model).toBe("off");
  } finally {
    await gateway.stop();
  }
});
