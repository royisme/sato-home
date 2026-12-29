// Purpose: the Models page's API boundary (k-models-control-1): GET and PUT /api/models carry the page token, a
// well-formed answer passes typed, a malformed one fails, a refused token becomes SessionExpired, and the
// server's JSON reason reaches the page.
import { describe, expect, it } from "vitest";
import { fetchModels, isModelsSnapshot, type ModelsSnapshot, putModels, SessionExpired } from "../src/modelsApi";

const SNAP: ModelsSnapshot = {
  controller: {
    provider: "google",
    model: "gemini-lite",
    thinking: "minimal",
    options: ["google/gemini-lite", "google/gemini-flash"],
  },
  self: { model: null, thinking: "minimal", options: ["google/gemini-lite", "google/gemini-flash"] },
  mouth: {
    enabled: true,
    provider: "google",
    model: "gemini-flash",
    thinking: "low",
    options: ["google/gemini-lite", "google/gemini-flash"],
  },
  judge: { model: "typesafe/jev-1.14", options: ["off", "typesafe/jev-1.14"] },
  task: { kind: "pi", model: "opencode-go/deepseek", editable: true, options: ["opencode-go/deepseek"] },
  vision: { model: "google/gemini-flash", options: ["google/gemini-flash"] },
  stt: { provider: "elevenlabs", model: "scribe", options: ["elevenlabs/scribe"] },
  tts: { provider: "elevenlabs", model: "flash", options: ["elevenlabs/flash"] },
  webSearch: {
    engine: "auto",
    model: "",
    defaultModel: "gemini-search",
    engines: ["auto", "tavily", "brave", "exa", "gemini"],
    configuredEngines: ["tavily"],
    modelOptions: ["gemini-search"],
  },
  reviewer: { models: ["codex/gpt-sol", "google/gemini-neon"], maxPerTask: 3 },
  thinkingLevels: ["off", "minimal", "low", "medium", "high"],
};

type Call = { url: string; init?: RequestInit };
const deps = (answer: () => Response) => {
  const calls: Call[] = [];
  return {
    calls,
    deps: {
      fetch: async (url: string, init?: RequestInit) => {
        calls.push(init === undefined ? { url } : { url, init });
        return answer();
      },
      token: () => "tok",
    },
  };
};

describe("models api", () => {
  it("reads the snapshot with the token", async () => {
    const rig = deps(() => Response.json(SNAP));
    await expect(fetchModels(rig.deps)).resolves.toEqual(SNAP);
    expect(rig.calls[0]?.url).toBe("/api/models?token=tok");
  });

  it("checks the shape, including the optional local loaded name", () => {
    expect(isModelsSnapshot(SNAP)).toBe(true);
    expect(isModelsSnapshot({ ...SNAP, stt: { ...SNAP.stt, loaded: "cohere-asr-nano-zh-en-fr-q8" } })).toBe(true);
    expect(isModelsSnapshot({ ...SNAP, tts: { ...SNAP.tts, loaded: null } })).toBe(true);
    expect(isModelsSnapshot({ ...SNAP, stt: { ...SNAP.stt, loaded: 3 } })).toBe(false);
    expect(isModelsSnapshot({ ...SNAP, self: { ...SNAP.self, model: 3 } })).toBe(false);
    expect(isModelsSnapshot({ ...SNAP, reviewer: { models: [] } })).toBe(false);
  });

  it("puts one action as JSON and returns the result", async () => {
    const rig = deps(() => Response.json({ result: "pending", models: SNAP }));
    const answer = await putModels(rig.deps, { target: "thinking", layer: "controller", level: "high" });
    expect(answer.result).toBe("pending");
    expect(rig.calls[0]?.init?.method).toBe("PUT");
    expect(JSON.parse(String(rig.calls[0]?.init?.body))).toEqual({
      target: "thinking",
      layer: "controller",
      level: "high",
    });
  });

  it("turns a refused token into SessionExpired and a 400 into its reason", async () => {
    await expect(fetchModels(deps(() => new Response("forbidden", { status: 403 })).deps)).rejects.toBeInstanceOf(
      SessionExpired,
    );
    await expect(
      putModels(deps(() => Response.json({ error: "not a listed choice for judge" }, { status: 400 })).deps, {
        target: "judge",
        model: "x",
      }),
    ).rejects.toThrow("not a listed choice for judge");
    await expect(fetchModels(deps(() => Response.json({ nope: 1 })).deps)).rejects.toThrow("unexpected answer");
  });
});
