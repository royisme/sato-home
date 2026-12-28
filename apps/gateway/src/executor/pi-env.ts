// The environment a pi child keeps (pi-session.ts reads the lists; the dream spawn shares them).
// Callers: executor/pi-session.ts.

/** The host variables a child keeps; exported so the dream spawn uses this same allowlist. */
export const KEPT_ENV = ["PATH", "HOME", "TMPDIR", "LANG"];

/**
 * The provider credentials pi reads from the environment (pi `docs/providers.md`). The voice-side keys
 * are deliberately absent: GEMINI_API_KEY, FISH_AUDIO_API_KEY and the Telegram pair stay in our
 * process (claude/executor.ts makes the same cut, RULES "never put an API key ...").
 */
/** Exported for the dream spawn: same providers, still no voice-side key. */
export const PROVIDER_ENV = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_BASE_URL",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "DEEPSEEK_API_KEY",
  "ZAI_API_KEY",
  "OPENROUTER_API_KEY",
  "XAI_API_KEY",
  "GROQ_API_KEY",
  "MISTRAL_API_KEY",
];
