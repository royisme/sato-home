// The environment allowlist, on its own so read-only checks (ops/doctor.ts) can read the key
// names without importing the runtime config, whose module scope opens (and may create) the
// owner's config file.

/** Environment variables the server reads. Nothing else from process.env is used. */
export const ENV_KEYS = [
  "GEMINI_API_KEY",
  "FISH_AUDIO_API_KEY",
  // The Fish voice id the TTS speaks in; absent, `voice/tts.ts` FISH_REFERENCE_ID is the voice.
  "FISH_AUDIO_VOICE_ID",
  // The ElevenLabs key and voice id (s-voice-1): the other speech synthesis provider. The key is
  // read by the server only when the config names that provider, and it is never printed.
  "ELEVENLABS_API_KEY",
  "ELEVENLABS_VOICE_ID",
  // The owner's own TTS service (k-tts-1): read only when the config names omnivoice the speech
  // synthesis provider, and never printed; absent, every sentence falls back to Fish.
  "OMNIVOICE_API_KEY",
  // Its endpoint, the full URL (k-omnivoice-url-1): not a secret; `voice/tts-omnivoice.ts` checks it.
  // Absent or invalid, every sentence falls back the same way.
  "OMNIVOICE_URL",
  "TELEGRAM_BOT_TOKEN",
  "TELEGRAM_CHAT_ID",
  "HOMEAGENT_WORKSPACE",
  // The LAN device listener (s-dev-1): off unless the host is set; non-loopback needs the TLS pair.
  "HOMEAGENT_DEVICE_HOST",
  "HOMEAGENT_DEVICE_PORT",
  "HOMEAGENT_DEVICE_TLS_CERT",
  "HOMEAGENT_DEVICE_TLS_KEY",
  // LiveKit room access for the board (k-lkboard-1): all optional until voice room is configured.
  "LIVEKIT_URL",
  "LIVEKIT_API_KEY",
  "LIVEKIT_API_SECRET",
  // The room server binary ops/livekit-run.ts starts (k-lkserver-1); optional, default <home>/bin/livekit-server.
  "LIVEKIT_SERVER_BIN",
  // The owner's web password when remote web access (`web.bind: "lan"`) or local login is enabled (k-webauth-1).
  "HOMEAGENT_WEB_PASSWORD",
  // The Discord bot token (k-discord-1): read only when discord.enabled is on, never printed.
  "DISCORD_BOT_TOKEN",
  // The relay pairing token (k-relay-1): read only when relay.enabled is on, never printed.
  "HOMEAGENT_RELAY_TOKEN",
  // The web_search engines' keys (k-models-control-1): optional, read only for the engine the config names, never printed.
  "TAVILY_API_KEY",
  "BRAVE_API_KEY",
  "EXA_API_KEY",
] as const;

export type EnvKey = (typeof ENV_KEYS)[number];

/**
 * The keys with no default: only these fail a missing-key check (ops/doctor.ts). Every other
 * ENV_KEYS key is optional — the code has its own default without it (i-doctor, s-inst-2).
 */
export const REQUIRED_KEYS: readonly EnvKey[] = ["GEMINI_API_KEY", "FISH_AUDIO_API_KEY"];
