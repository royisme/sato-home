// Proves configureModels wiring: provider discovery installs new models, persists choices, authenticates from env.json and preserves arbitrary TTS models across restarts and live saves.
import { expect, spyOn, test } from "bun:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProviderModels, ELEVENLABS_MODELS_URL } from "../config/provider-models";
import { configureModels } from "./configure-models";
import { createPiFile } from "./pi-providers";
import { config, persisted } from "../config";
import { loadConfig, saveConfig } from "../config/store";

/** A temporary pi models.json with no block, so no test reads the real one. */
function noBlocks() {
  const path = join(mkdtempSync(join(tmpdir(), "homeagent-pi-")), "models.json");
  writeFileSync(path, JSON.stringify({ providers: {} }));
  return createPiFile({ path });
}

test("startup installs provider-listed Google ids without switching the saved controller; a tapped new model resolves in Pi", async () => {
  const models = createModels();
  const applied: string[] = [];
  const original = persisted.controller.llm;
  const originalAllowlist = persisted.controller.allowlist;
  const cacheDir = mkdtempSync(join(tmpdir(), "homeagent-configure-"));
  const network = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0]) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === "generativelanguage.googleapis.com") return Response.json({ models: [
      { name: "models/gemini-3.5-flash-lite", supportedGenerationMethods: ["generateContent"], inputTokenLimit: 5000, outputTokenLimit: 1000 },
      { name: "models/gemini-catalog-only", supportedGenerationMethods: ["generateContent"], inputTokenLimit: 10000, outputTokenLimit: 2000 },
    ] });
    return Response.json({ data: [] });
  }, { preconnect: fetch.preconnect }));
  try {
    const catalog = createProviderModels({ googleKey: "test-only", cacheDir, listPi: async () => "provider model context max-out thinking images\nmagpie group/text 128K 8K no no" });
    const piFile = noBlocks();
    const wiring = await configureModels(models, "test-only", {
      catalog, piFile, onStage() {},
    });
    wiring.choice.attachController({ busy: () => false, apply: async (choice) => { applied.push(choice.model); } });
    expect(wiring.choice.controller().model).toBe(original.model);
    expect(applied).toEqual([]);
    expect(models.getProviders().map((provider) => provider.id)).toEqual(["google"]);
    expect(models.getModel("google", "gemini-catalog-only")).toMatchObject({
      id: "gemini-catalog-only", contextWindow: 10000, maxTokens: 2000,
    });
    expect(await wiring.choice.pickCatalogModel("c", "google", "gemini-catalog-only")).toBe("switched");
    expect(applied).toEqual(["gemini-catalog-only"]);
    expect(loadConfig().config.controller.allowlist).toContain("gemini-catalog-only");
    // Reopening from persisted config uses the selected model, with no automatic fallback.
    persisted.controller.llm = loadConfig().config.controller.llm;
    const restarted = await configureModels(createModels(), "test-only", {
      catalog, piFile, onStage() {},
    });
    expect(restarted.choice.controller().model).toBe("gemini-catalog-only");
  } finally {
    persisted.controller.llm = original;
    saveConfig({ controller: { llm: original, allowlist: originalAllowlist } });
    network.mockRestore();
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test("a controller model request authenticates google with a key that is only in env.json, and process.env has no GEMINI_API_KEY", async () => {
  // The controller may not depend on a shell variable: since k-env-1 the key lives only in env.json.
  const shellKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  const models = createModels();
  try {
    const wiring = await configureModels(models, "test-key", {
      onStage() {}, piFile: noBlocks(),
      // No discovery here: the fake catalog answers from nothing, so nothing reaches the network.
      catalog: { refresh: async () => true, list: () => [], get: () => undefined, source: () => "builtin" },
    });
    // What pi-ai's applyAuth resolves first on a controller request: the google provider's auth.
    const model = models.getModel("google", wiring.choice.controller().model)!;
    expect(await models.getAuth(model)).toMatchObject({ auth: { apiKey: "test-key" }, source: "env.json" });
  } finally {
    if (shellKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = shellKey;
  }
});

test("configureModels preserves a custom persisted TTS model, reflects CLI config updates live and allows switching via discovered ElevenLabs models", async () => {
  const originalVoice = { ...persisted.voice };
  const cacheDir = mkdtempSync(join(tmpdir(), "homeagent-cfg-tts-"));
  const network = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0]) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === ELEVENLABS_MODELS_URL) {
      return Response.json([
        { model_id: "eleven_v4_turbo", name: "Eleven v4 Turbo", can_do_text_to_speech: true },
        { model_id: "eleven_v3", name: "Eleven v3", can_do_text_to_speech: true },
        { model_id: "eleven_flash_v2_5", name: "Eleven Flash v2.5", can_do_text_to_speech: true },
      ]);
    }
    return Response.json({ models: [{ name: "models/gemini-3.5-flash-lite", supportedGenerationMethods: ["generateContent"] }] });
  }, { preconnect: fetch.preconnect }));
  try {
    saveConfig({ voice: { tts: { provider: "elevenlabs", model: "eleven_v4" } } });
    const catalog = createProviderModels({
      googleKey: "test-only",
      elevenLabsKey: "eleven-test-key",
      cacheDir,
      listPi: async () => "provider model context max-out thinking images\nmagpie group/text 128K 8K no no",
    });
    const wiring = await configureModels(createModels(), "test-only", {
      catalog,
      elevenLabsKey: "eleven-test-key",
      piFile: noBlocks(),
      onStage() {},
    });
    expect(wiring.choice.voice().tts).toEqual({ provider: "elevenlabs", model: "eleven_v4" });

    // An external saveConfig (like the CLI) is visible through choice.voice() without restart.
    saveConfig({ voice: { tts: { provider: "elevenlabs", model: "eleven_v3" } } });
    expect(wiring.choice.voice().tts).toEqual({ provider: "elevenlabs", model: "eleven_v3" });

    expect(wiring.choice.switchTts("elevenlabs", "eleven_v4_turbo")).toBe("switched");
    expect(wiring.choice.voice().tts).toEqual({ provider: "elevenlabs", model: "eleven_v4_turbo" });
    expect(loadConfig().config.voice.tts).toEqual({ provider: "elevenlabs", model: "eleven_v4_turbo" });
  } finally {
    saveConfig({ voice: originalVoice });
    network.mockRestore();
    rmSync(cacheDir, { recursive: true, force: true });
  }
});
