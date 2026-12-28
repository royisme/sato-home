// The owner's own TTS service (k-tts-1): it takes the Fish request unchanged (the body, the
// headers, the bearer key), so `voice/tts.ts` speaks through it with only the address changed.
// The address is the owner's `OMNIVOICE_URL` env key (k-omnivoice-url-1); this module owns its
// one check, used at both boundaries that receive it: `config set` (`cli/env-cli.ts`) and the
// speech chain (`voice/tts-provider.ts`). Pure: no I/O, no key, nothing a test must replace.

/** Hosts plain http may reach: the owner's own machine, so the bearer key never crosses a network in clear. */
const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "[::1]", "::1"];

/** The hosts the speech chain already calls with their own keys: the omnivoice key must never reach them. */
const PROVIDER_HOSTS = ["api.fish.audio", "api.elevenlabs.io"];

/**
 * A path segment shaped like a credential: one that starts with a known key prefix (`sk-`, `AIza`, `ghp_`,
 * `glpat-`, `xox?-`), or 24 or more characters of [A-Za-z0-9_-] holding upper case, lower case and a digit.
 * `OMNIVOICE_URL` is not a secret, so `config list` and `config get` print it, and a token in its path would be
 * printed with it. Must not match ordinary paths such as `/v1/tts`, `/speech/synthesize`, `/api/v1/audio/tts` or
 * `/synthesize-speech-stream-v2`, nor a word that only contains a prefix (`desk-top`, `task-tts`).
 */
const KEY_SEGMENT = /^(?:sk-|AIza|ghp_|glpat-|xox[a-z]-)|^(?=[A-Za-z0-9_-]{24,}$)(?=.*[a-z])(?=.*[A-Z])(?=.*\d)/;
/** A segment of 32 or more hex digits (a key or digest); must not match a short id such as `v1` or `2024`. */
const HEX_SEGMENT = /^[0-9a-fA-F]{32,}$/;
/** Segments whose next segment is the credential itself, compared in lower case. */
const KEY_NAMES = ["token", "key", "api-key", "apikey"];

/**
 * Why `raw` cannot be the omnivoice endpoint, or undefined when it can: a full https: URL (http: only on
 * a loopback host) with no user name, password, query or fragment, not a host of the speech chain's other
 * providers, and no key-shaped path segment. The path is kept as written: the
 * owner gives the whole endpoint, and nothing is appended to it.
 */
export function omnivoiceUrlProblem(raw: string): string | undefined {
  const value = raw.trim();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "OMNIVOICE_URL must be a full URL, for example https://tts.example.com/v1/tts";
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK_HOSTS.includes(url.hostname))) {
    return "OMNIVOICE_URL must use https:, or http: only on 127.0.0.1, localhost or [::1]";
  }
  if (url.username !== "" || url.password !== "") return "OMNIVOICE_URL must not hold a user name or password";
  if (PROVIDER_HOSTS.includes(url.hostname.toLowerCase().replace(/\.$/, ""))) {
    return "OMNIVOICE_URL must not be the Fish or ElevenLabs address: the omnivoice key would be sent there";
  }
  const segments = url.pathname.split("/");
  const tokenLike = segments.some((segment, index) =>
    KEY_SEGMENT.test(segment) || HEX_SEGMENT.test(segment)
    || (KEY_NAMES.includes(segment.toLowerCase()) && (segments[index + 1] ?? "") !== ""));
  if (tokenLike) return "OMNIVOICE_URL must not hold a key or token in its path: config list prints it";
  // The raw text too: `new URL` drops an empty `?` or `#`, and the raw text is what is sent.
  if (url.search !== "" || url.hash !== "" || /[?#]/.test(value)) return "OMNIVOICE_URL must not hold a query or a fragment";
  return undefined;
}

/** The endpoint to call: `raw` trimmed when it passes `omnivoiceUrlProblem`, else undefined. */
export function parseOmnivoiceUrl(raw: string | undefined): string | undefined {
  return raw === undefined || omnivoiceUrlProblem(raw) !== undefined ? undefined : raw.trim();
}
