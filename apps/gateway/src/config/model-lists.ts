// The code-side allowlists of the model layers (docs/architecture.md 6.1). Pure data: the model
// holder and the picker read it. The task layer's allowlist is the persisted `task.allowlist`
// (config/schema.ts), not listed here.

/** A controller (conversation LLM) choice; only the Google provider is installed (run.ts). */
export type ControllerChoice = { provider: string; model: string; thinking: string };

/** The pinned controller model first: the default the registry falls back to. */
export const CONTROLLER_CHOICES: ControllerChoice[] = [
  { provider: "google", model: "gemini-3.5-flash-lite", thinking: "minimal" },
  { provider: "google", model: "gemini-3.5-flash", thinking: "minimal" },
];

/** Captured from the installed `pi --list-models magpie`; fallback for the code-side task/vision ids. */
export const MAGPIE_FALLBACK_MODELS = `provider model context max-out thinking images
magpie auto/gpt-6.1-sol 1.0M 524.3K yes yes
magpie codex/gpt-6.1-terra 500K 128K yes yes
magpie group/deepseek-flash 1M 384K yes yes
magpie minimax-cn/MiniMax-M3 1M 524.3K yes yes`;

/**
 * The local voice services whose model is a key, not a model id (k-localname-1): the service's own
 * `/v1/models` says which model it has loaded, so the config stores the service's name.
 */
export const LOCAL_PROVIDERS = ["cohere-local", "breeze-local"] as const;

/** Fixed STT picks for streaming: ElevenLabs live, Google live transcription, and the local Cohere service. */
export const STT_MODELS = [
  { provider: "elevenlabs", model: "scribe_v3_live" },
  { provider: "google", model: "gemini-3.5-transcribe-live" },
  // The local Cohere ASR service (`voice/stt-local-cohere.ts`); appended so [0] and [1] stay the defaults.
  // The model id is the service's own name, not the model it has loaded (k-localname-1).
  { provider: "cohere-local", model: "cohere-local" },
] as const;

/** One STT and one TTS provider+model, also used by the controller's pair switch. */
export type VoicePair = {
  stt: { provider: string; model: string };
  tts: { provider: string; model: string };
};

/** The /model TTS layer's built-in choices. */
export const VOICE_PAIRS: VoicePair[] = [
  {
    stt: STT_MODELS[1],
    tts: { provider: "fish", model: "s2.1-pro-free" },
  },
  {
    // The other speech synthesis provider (s-voice-1): the same speech recognition, ElevenLabs
    // for the voice. The model is pinned here, so the config carries it when the owner switches.
    stt: STT_MODELS[1],
    tts: { provider: "elevenlabs", model: "eleven_flash_v2_5" },
  },
  {
    // The owner's own speech synthesis service (k-tts-1): omnivoice takes the Fish request
    // unchanged, and any sentence it cannot start is spoken by ElevenLabs, then Fish (k-tts-2).
    // The model id is the service's own name; the address is a code constant
    // (`voice/tts-omnivoice.ts`), not a config field.
    stt: STT_MODELS[1],
    tts: { provider: "omnivoice", model: "omnivoice" },
  },
  {
    // Local Breeze TTS 2 (`voice/tts-local-breeze.ts`); a sentence it cannot start goes down the chain.
    // The model id is the service's own name, not the model it has loaded (k-localname-1).
    stt: STT_MODELS[1],
    tts: { provider: "breeze-local", model: "breeze-local" },
  },
];

/** Fish Audio TTS engine models from its API docs; s2.1-pro-free stays first as the default. */
export const FISH_TTS_MODELS = ["s2.1-pro-free", "s2.1-pro", "s2-pro", "drama-3"] as const;
