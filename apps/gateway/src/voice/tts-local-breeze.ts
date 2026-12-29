// Local Breeze TTS 2 (`breeze-tts-serve` on this Mac) as a speech step: one OpenAI-style
// `/v1/audio/speech` request per sentence, answered with a whole WAV, which becomes the 16 kHz mono
// PCM16 chunks every TTS step yields. Supports inline vocal events (`[笑]`, `[叹气]`, `(sigh)`, ...)
// and an optional leading `[语气 ...]` / `[tone ...]` directive extracted into `instruct` with
// `cfg_scale: 1.5` (Voice Direction). No key: the service listens on loopback.
//
// Callers: `voice/tts-provider.ts` (step `breeze-local`), `ops/provider-probes.ts` (its `/health`)
// and tests, which pass `url` and `fetchImpl`.

/** The service's default address; HOMEAGENT_BREEZE_TTS_URL or `options.url` replaces it. */
export const LOCAL_BREEZE_TTS_URL = "http://127.0.0.1:18094/v1/audio/speech";
/** The model id the service answers to, also the id the /model TTS layer lists. */
export const LOCAL_BREEZE_TTS_MODEL = "breeze-tts-2-q3-q4-offloadte";
/** Default CFG scale for Voice Direction when an inline `[语气 ...]` / `[tone ...]` directive is present. */
export const BREEZE_DIRECTION_CFG = 1.5;
/** The sample rate every TTS step yields. */
const TARGET_RATE = 16_000;
/** 200 ms of 16 kHz PCM16 per yielded chunk. */
const CHUNK_BYTES = 6400;

export const breezeTtsUrl = (): string => process.env.HOMEAGENT_BREEZE_TTS_URL || LOCAL_BREEZE_TTS_URL;

export type BreezeLocalOptions = { url?: string; model?: string; cfgScale?: number; fetchImpl?: typeof fetch };

const TONE_DIRECTIVE = /\[(?:语气|tone)[:：\s]+([^\]]{1,60})\]/giu;

/** Extracts `[语气 ...]` / `[tone ...]` directives into Breeze's `instruct` field and leaves spoken text + inline vocal events intact. */
export function extractBreezeDirectives(text: string): { input: string; instruct?: string } {
  const parts: string[] = [];
  const input = text
    .replace(TONE_DIRECTIVE, (_match, body: string) => {
      const cleaned = body.trim();
      if (cleaned) parts.push(cleaned);
      return "";
    })
    .replace(/\s+/g, " ")
    .trim();
  return parts.length > 0 ? { input, instruct: parts.join("，") } : { input };
}

/**
 * PCM16 RIFF/WAVE bytes as 16 kHz mono PCM16LE: channels averaged, other rates resampled linearly.
 * Throws on a file that is not 16-bit PCM WAV. A streamed header's unknown data size (0 or
 * 0xFFFFFFFF) reads to the end of the bytes.
 */
export function wavToPcm16k(wav: Uint8Array): Uint8Array {
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const tag = (at: number) => String.fromCharCode(...wav.subarray(at, at + 4));
  if (wav.byteLength < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("not a RIFF/WAVE file");
  let format: { code: number; channels: number; rate: number; bits: number } | undefined;
  let data: Uint8Array | undefined;
  for (let at = 12; at + 8 <= wav.byteLength && data === undefined;) {
    const size = view.getUint32(at + 4, true);
    const body = at + 8;
    if (tag(at) === "fmt ") {
      format = { code: view.getUint16(body, true), channels: view.getUint16(body + 2, true), rate: view.getUint32(body + 4, true), bits: view.getUint16(body + 14, true) };
    }
    if (tag(at) === "data") data = wav.subarray(body, size === 0 || size === 0xffffffff ? wav.byteLength : Math.min(body + size, wav.byteLength));
    at = body + size + (size % 2);
  }
  if (format === undefined || data === undefined) throw new Error("wav has no fmt or data chunk");
  const { code, channels, rate, bits } = format;
  if (code !== 1 || bits !== 16 || channels < 1 || rate < 1) throw new Error(`unsupported wav: format ${code}, ${bits} bits, ${channels} channels`);
  const samples = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const frames = Math.floor(data.byteLength / (2 * channels));
  const mono = Float32Array.from({ length: frames }, (_, i) => {
    let sum = 0;
    for (let c = 0; c < channels; c++) sum += samples.getInt16((i * channels + c) * 2, true);
    return sum / channels;
  });
  const length = Math.floor((frames * TARGET_RATE) / rate);
  const out = new Uint8Array(length * 2);
  const written = new DataView(out.buffer);
  for (let i = 0; i < length; i++) {
    const at = (i * rate) / TARGET_RATE;
    const j = Math.floor(at);
    const next = mono[Math.min(j + 1, frames - 1)];
    written.setInt16(i * 2, Math.round(mono[j] + (next - mono[j]) * (at - j)), true);
  }
  return out;
}

/** One sentence from the local Breeze service, as 16 kHz mono PCM16 chunks; a refused request throws `breeze-local tts failed: <status> <body>`. */
export async function* synthesizeBreezeLocal(text: string, signal: AbortSignal, options: BreezeLocalOptions = {}): AsyncGenerator<Uint8Array> {
  const { input, instruct } = extractBreezeDirectives(text);
  if (input === "") return;
  const payload: Record<string, unknown> = {
    model: options.model ?? LOCAL_BREEZE_TTS_MODEL,
    input,
    response_format: "wav",
  };
  if (instruct !== undefined) {
    payload.instruct = instruct;
    payload.cfg_scale = options.cfgScale ?? BREEZE_DIRECTION_CFG;
  }
  const response = await (options.fetchImpl ?? fetch)(options.url ?? breezeTtsUrl(), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    signal,
  });
  if (!response.ok) throw new Error(`breeze-local tts failed: ${response.status} ${(await response.text()).slice(0, 200)}`);
  const pcm = wavToPcm16k(new Uint8Array(await response.arrayBuffer()));
  for (let at = 0; at < pcm.byteLength; at += CHUNK_BYTES) yield pcm.slice(at, at + CHUNK_BYTES);
}
