// Proves which env keys are required, optional and secret, so a new key cannot silently become required.
import { expect, test } from "bun:test";
import { ENV_KEYS, REQUIRED_KEYS } from "./env-keys";
import { SECRET_KEYS } from "./env-store";

test("only the two provider keys are required; every other ENV_KEYS key has a default", () => {
  expect(REQUIRED_KEYS).toEqual(["GEMINI_API_KEY", "FISH_AUDIO_API_KEY"]);
  for (const key of REQUIRED_KEYS) expect((ENV_KEYS as readonly string[]).includes(key)).toBe(true);
  expect(ENV_KEYS.filter((key) => !REQUIRED_KEYS.includes(key))).toEqual([
    "FISH_AUDIO_VOICE_ID", "ELEVENLABS_API_KEY", "ELEVENLABS_VOICE_ID", "OMNIVOICE_API_KEY", "OMNIVOICE_URL", "TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID", "HOMEAGENT_WORKSPACE",
    "HOMEAGENT_DEVICE_HOST", "HOMEAGENT_DEVICE_PORT", "HOMEAGENT_DEVICE_TLS_CERT", "HOMEAGENT_DEVICE_TLS_KEY",
    "LIVEKIT_URL", "LIVEKIT_API_KEY", "LIVEKIT_API_SECRET", "LIVEKIT_SERVER_BIN", "HOMEAGENT_WEB_PASSWORD",
    "DISCORD_BOT_TOKEN", "HOMEAGENT_RELAY_TOKEN", "TAVILY_API_KEY", "BRAVE_API_KEY", "EXA_API_KEY",
  ]);
});

test("the livekit keys are optional and secret (k-lkboard-1)", () => {
  for (const key of ["LIVEKIT_API_KEY", "LIVEKIT_API_SECRET"] as const) {
    expect((ENV_KEYS as readonly string[]).includes(key)).toBe(true);
    expect(REQUIRED_KEYS.includes(key)).toBe(false);
    expect(SECRET_KEYS.includes(key)).toBe(true);
  }
});

test("the omnivoice key is a known, secret, optional key (k-tts-1)", () => {
  expect((ENV_KEYS as readonly string[]).includes("OMNIVOICE_API_KEY")).toBe(true);
  expect(REQUIRED_KEYS.includes("OMNIVOICE_API_KEY")).toBe(false);
  expect(SECRET_KEYS.includes("OMNIVOICE_API_KEY")).toBe(true);
});

test("the omnivoice address is a known, optional key that is not secret (k-omnivoice-url-1)", () => {
  expect((ENV_KEYS as readonly string[]).includes("OMNIVOICE_URL")).toBe(true);
  expect(REQUIRED_KEYS.includes("OMNIVOICE_URL")).toBe(false);
  expect(SECRET_KEYS.includes("OMNIVOICE_URL")).toBe(false);
});

test("HOMEAGENT_WEB_PASSWORD is a known, secret, optional key (k-webauth-1)", () => {
  expect((ENV_KEYS as readonly string[]).includes("HOMEAGENT_WEB_PASSWORD")).toBe(true);
  expect(REQUIRED_KEYS.includes("HOMEAGENT_WEB_PASSWORD")).toBe(false);
  expect(SECRET_KEYS.includes("HOMEAGENT_WEB_PASSWORD")).toBe(true);
});

test("the Discord bot token and the relay pairing token are known, optional and secret (k-wave4wire-1)", () => {
  for (const key of ["DISCORD_BOT_TOKEN", "HOMEAGENT_RELAY_TOKEN"] as const) {
    expect((ENV_KEYS as readonly string[]).includes(key)).toBe(true);
    expect(REQUIRED_KEYS.includes(key)).toBe(false);
    expect(SECRET_KEYS.includes(key)).toBe(true);
  }
});

test("the web search engine keys are known, optional and secret (k-models-control-1)", () => {
  for (const key of ["TAVILY_API_KEY", "BRAVE_API_KEY", "EXA_API_KEY"] as const) {
    expect((ENV_KEYS as readonly string[]).includes(key)).toBe(true);
    expect(REQUIRED_KEYS.includes(key)).toBe(false);
    expect(SECRET_KEYS.includes(key)).toBe(true);
  }
});
