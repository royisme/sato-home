// Purpose: Settings' Models section (k-models-control-1) renders on the server per state: loading, an error with
// Retry, and ready with all four groups (conversation, execution and media, web search, read-only security), the
// Follow main choice, the judge's Off, the set engine keys and each row's save feedback, in en and zh.
import { renderToString } from "@solidjs/web";
import { createComponent } from "solid-js";
import { describe, expect, it } from "vitest";
import { type ModelsState, ModelsView, type RowStatus } from "../src/ModelsPage";
import type { ModelsSnapshot } from "../src/modelsApi";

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

const noop = () => {};
const render = (state: ModelsState, locale: "en" | "zh" = "en", status: Record<string, RowStatus> = {}) =>
  renderToString(() =>
    createComponent(ModelsView, {
      locale,
      state,
      status,
      onAction: noop,
      onRetry: noop,
      onReload: noop,
    }),
  );

describe("models page", () => {
  it("shows loading, expired with Reload, and an error with Retry", () => {
    expect(render({ kind: "loading" })).toContain("Reading models");
    const expired = render({ kind: "expired" });
    expect(expired).toContain("Session expired. Reload to reconnect.");
    expect(expired).toContain("Reload");
    expect(expired).not.toContain("Retry");
    expect(render({ kind: "expired" }, "zh")).toContain("重新加载");
    const failed = render({ kind: "error", reason: "boom" });
    expect(failed).toContain("Could not read models: boom");
    expect(failed).toContain("Retry");
  });

  it("shows every group when ready, the reviewer read-only", () => {
    const html = render({ kind: "ready", models: SNAP });
    for (const word of ["Conversation", "Execution &amp; media", "Web search", "Security (read-only)"])
      expect(html).toContain(word);
    for (const word of [
      "Main brain",
      "Self / autonomous",
      "Follow main",
      "Voice mouth",
      "Hearing judge",
      "Background task",
      "Vision",
      "Speech to text",
      "Text to speech",
      "Grounding model",
      "Default (gemini-search)",
      "Keys set: tavily",
    ]) {
      expect(html).toContain(word);
    }
    expect(html).toContain("codex/gpt-sol, then google/gemini-neon");
    expect(html).toContain('data-readonly="true"');
    expect(html).toContain(">Off<");
    expect(html.match(/<select/g)?.length).toBe(13);
  });

  it("shows each row's feedback and Reload when the session expired", () => {
    const html = render({ kind: "ready", models: SNAP }, "en", {
      controller: { kind: "pending" },
      judge: { kind: "error", reason: "nope" },
      vision: { kind: "saved" },
      stt: { kind: "expired" },
    });
    expect(html).toContain("Applies after the current turn");
    expect(html).toContain("Not saved: nope");
    expect(html).toContain("Saved");
    expect(html).toContain("Session expired");
    expect(html).toContain("Reload");
  });

  it("shows the loaded local model hint and the no-name text in en and zh (k-localname-1)", () => {
    const local = {
      ...SNAP,
      stt: { ...SNAP.stt, provider: "cohere-local", model: "cohere-local", loaded: "cohere-asr-nano-zh-en-fr-q8" },
      tts: { ...SNAP.tts, provider: "breeze-local", model: "breeze-local", loaded: null },
    };
    const en = render({ kind: "ready", models: local }, "en");
    expect(en).toContain("Loaded in the service: cohere-asr-nano-zh-en-fr-q8");
    expect(en).toContain("the local service gave no model name");
    expect(en).toContain("Answers every conversation with you.");
    const zh = render({ kind: "ready", models: local }, "zh");
    expect(zh).toContain("服务里加载的是：cohere-asr-nano-zh-en-fr-q8");
    expect(zh).toContain("本地服务没有报出模型名");
    expect(zh).toContain("回答你的每一次对话。");
  });

  it("speaks Chinese", () => {
    const html = render({ kind: "ready", models: SNAP }, "zh");
    expect(html).toContain("主大脑");
    expect(html).toContain("跟随主对话");
    expect(html).toContain("安全（只读）");
  });
});
