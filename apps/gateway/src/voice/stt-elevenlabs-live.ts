// Streaming and batch ElevenLabs STT: `scribe_v3_live` over `/v1/speech-to-text/realtime` for
// live turns with interim transcripts, and `scribe_v3` batch HTTP for whole recordings and Gemini
// Live fallback turns. Callers: `voice/stt-batch.ts`, `voice/stt-fallback.ts`. Seams a test replaces:
// `openSocket` and `fetchImpl`.

import { redact, type LiveSocket, type SttCallbacks, type SttTurnLike, type Transcript } from "./stt";

/** One batch request per utterance or whole recording. */
const STT_BATCH_URL = "https://api.elevenlabs.io/v1/speech-to-text";
/** The batch model the evidence checked (d-sttfirst-1), not the realtime one. */
export const STT_BATCH_MODEL_ID = "scribe_v3";
/** 16-bit little-endian PCM at 16 kHz, single channel: exactly the format the turn holds. */
const STT_FILE_FORMAT = "pcm_s16le_16";

/** ElevenLabs Realtime STT WebSocket endpoint. */
export const ELEVENLABS_STT_LIVE_URL = "wss://api.elevenlabs.io/v1/speech-to-text/realtime";
/** The live streaming STT model: supports interim partial transcripts and manual commit. */
export const ELEVENLABS_STT_LIVE_MODEL = "scribe_v3_live";

/** Whether ElevenLabs STT is available: its key is set and not empty (the rule the speech paths and /model share). */
export const hasElevenLabsKey = (key: string | undefined): key is string => key !== undefined && key !== "";

const SAMPLE_RATE = 16_000;
/** 100 ms chunks at 16 kHz PCM16. */
const CHUNK_SAMPLES = 1600;
const SOCKET_OPEN = 1;
const OPEN_TIMEOUT_MS = 10_000;
const FINAL_TIMEOUT_MS = 8_000;

/** WebSocket factory that supplies headers without placing the key in the URL. */
export type OpenHeaderSocket = (url: string, headers: Record<string, string>) => LiveSocket;

/** Open a Bun WebSocket with HTTP upgrade headers (Bun's runtime overload takes `{ headers }`, while DOM types omit it). */
export const openHeaderSocket: OpenHeaderSocket = (url, headers) =>
  Reflect.construct(WebSocket, [url, { headers }]) as LiveSocket;

export type ElevenLabsLiveSttOptions = {
  apiKey: string;
  callbacks: SttCallbacks;
  model?: string;
  /** Tests pass a fake socket factory. */
  openSocket?: OpenHeaderSocket;
  openTimeoutMs?: number;
  finalTimeoutMs?: number;
};

type InboundEvent = {
  message_type?: unknown;
  text?: unknown;
  error?: unknown;
  message?: unknown;
};

/** One batch transcript of one utterance; an answer of an unknown shape is the empty transcript. */
export async function transcribeElevenLabs(
  pcm: Int16Array,
  apiKey: string,
  signal: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  // A copy, so the body holds whole samples of the utterance and nothing else of the buffer.
  const bytes = new Uint8Array(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength));
  // No `language_code`: the provider detects the language, as Gemini's empty `languageCodes` does.
  const form = new FormData();
  form.append("model_id", STT_BATCH_MODEL_ID);
  form.append("file_format", STT_FILE_FORMAT);
  form.append("file", new Blob([bytes]), "utterance.pcm");
  const response = await fetchImpl(STT_BATCH_URL, { method: "POST", headers: { "xi-api-key": apiKey }, body: form, signal });
  if (!response.ok) {
    // The body can echo the key back: it is scrubbed before it reaches an error a log may keep (D6).
    const detail = redact((await response.text()).slice(0, 400), apiKey);
    throw new Error(`elevenlabs stt failed: ${response.status} ${detail}`);
  }
  // The payload is the provider's: a shape it does not know is an empty transcript, never a throw (D11).
  try {
    const payload: unknown = await response.json();
    const text = typeof payload === "object" && payload !== null && "text" in payload ? payload.text : undefined;
    return typeof text === "string" ? text.trim() : "";
  } catch {
    return "";
  }
}

/** One live transcription turn over ElevenLabs `/v1/speech-to-text/realtime`. */
export class ElevenLabsLiveSttTurn implements SttTurnLike {
  private readonly model: string;
  private readonly ws: LiveSocket;
  private readonly openTimeoutMs: number;
  private readonly finalTimeoutMs: number;
  private readonly chunk = new Int16Array(CHUNK_SAMPLES);
  private chunkLen = 0;
  private readonly pendingChunks: Uint8Array[] = [];
  private ready = false;
  private ended = false;
  private commitSent = false;
  private settled = false;
  private closed = false;
  private spokenMs = 0;
  private finalText = "";
  private openTimer?: ReturnType<typeof setTimeout>;
  private finalTimer?: ReturnType<typeof setTimeout>;
  private resolveTurn!: (result: Transcript) => void;
  private readonly done: Promise<Transcript>;
  private readonly createdAt = Date.now();

  constructor(private readonly options: ElevenLabsLiveSttOptions) {
    this.model = options.model ?? ELEVENLABS_STT_LIVE_MODEL;
    this.openTimeoutMs = options.openTimeoutMs ?? OPEN_TIMEOUT_MS;
    this.finalTimeoutMs = options.finalTimeoutMs ?? FINAL_TIMEOUT_MS;
    this.done = new Promise((resolve) => {
      this.resolveTurn = resolve;
    });
    const url = `${ELEVENLABS_STT_LIVE_URL}?model_id=${encodeURIComponent(this.model)}&audio_format=pcm_16000&commit_strategy=manual`;
    const open = options.openSocket ?? openHeaderSocket;
    this.ws = open(url, { "xi-api-key": options.apiKey });
    this.bindSocket();
  }

  send(pcm: Int16Array): void {
    if (this.settled || this.ended || this.closed || pcm.length === 0) return;
    let offset = 0;
    while (offset < pcm.length) {
      const room = CHUNK_SAMPLES - this.chunkLen;
      const take = Math.min(room, pcm.length - offset);
      this.chunk.set(pcm.subarray(offset, offset + take), this.chunkLen);
      this.chunkLen += take;
      offset += take;
      if (this.chunkLen === CHUNK_SAMPLES) {
        this.pushChunkBytes(this.takeChunkBytes());
      }
    }
  }

  async end(spokenMs: number): Promise<Transcript> {
    this.spokenMs = spokenMs;
    if (this.settled) {
      const result = await this.done;
      return "text" in result ? result : { empty: "dropped", spokenMs };
    }
    this.ended = true;
    this.finalTimer = setTimeout(() => {
      this.stage("stt_timeout", { spoken_ms: this.spokenMs });
      this.settle({ empty: "dropped", spokenMs: this.spokenMs });
    }, this.finalTimeoutMs);
    if (this.chunkLen > 0) this.pendingChunks.push(this.takeChunkBytes());
    this.flushOutbound();
    return this.done;
  }

  close(): void {
    this.closed = true;
    this.settle({ empty: "dropped", spokenMs: this.spokenMs });
  }

  private bindSocket(): void {
    this.openTimer = setTimeout(() => {
      this.stage("stt_error", { message: `elevenlabs live session did not open within ${this.openTimeoutMs} ms` });
      this.settle({ empty: "dropped", spokenMs: this.spokenMs });
    }, this.openTimeoutMs);

    this.ws.onmessage = (event) => this.handleMessage(event.data);
    this.ws.onerror = () => {
      if (this.settled || this.closed) return;
      this.stage("stt_error", { message: "elevenlabs live websocket error" });
      this.settle({ empty: "dropped", spokenMs: this.spokenMs });
    };
    this.ws.onclose = (info) => {
      if (this.settled || this.closed) return;
      const reason = redact(info.reason ?? "", this.options.apiKey);
      this.stage("stt_error", { message: `elevenlabs live websocket closed (${info.code ?? 0}${reason ? `: ${reason}` : ""})` });
      this.settle({ empty: "dropped", spokenMs: this.spokenMs });
    };
  }

  private handleMessage(rawData: string | Uint8Array): void {
    if (this.settled || this.closed) return;
    const raw = typeof rawData === "string" ? rawData : new TextDecoder().decode(rawData);
    let parsed: InboundEvent;
    try {
      parsed = JSON.parse(raw) as InboundEvent;
    } catch {
      this.stage("stt_error", { message: `unparsable elevenlabs live message: ${redact(raw.slice(0, 200), this.options.apiKey)}` });
      this.settle({ empty: "dropped", spokenMs: this.spokenMs });
      return;
    }
    const type = typeof parsed.message_type === "string" ? parsed.message_type : "";
    if (type === "session_started") {
      if (this.openTimer !== undefined) clearTimeout(this.openTimer);
      this.openTimer = undefined;
      this.ready = true;
      this.stage("stt_open", { provider: "elevenlabs", model: this.model, ms_to_open: Date.now() - this.createdAt });
      this.flushOutbound();
      return;
    }
    if (type === "partial_transcript") {
      if (typeof parsed.text === "string" && parsed.text !== "") this.options.callbacks.onInterim(parsed.text);
      return;
    }
    if (type === "committed_transcript") {
      const piece = typeof parsed.text === "string" ? parsed.text.trim() : "";
      if (piece !== "") this.finalText = this.finalText === "" ? piece : `${this.finalText} ${piece}`;
      if (!this.ended) return;
      if (this.finalText !== "") {
        this.settle({ text: this.finalText });
        return;
      }
      this.stage("stt_empty", { spoken_ms: this.spokenMs, action: "dropped" });
      this.settle({ empty: "dropped", spokenMs: this.spokenMs });
      return;
    }
    if (type === "error" || type.endsWith("_error")) {
      const detail = typeof parsed.error === "string" ? parsed.error : typeof parsed.message === "string" ? parsed.message : type;
      this.stage("stt_error", { message: redact(detail, this.options.apiKey) });
      this.settle({ empty: "dropped", spokenMs: this.spokenMs });
    }
  }

  private takeChunkBytes(): Uint8Array {
    const bytes = new Uint8Array(this.chunkLen * 2);
    bytes.set(new Uint8Array(this.chunk.buffer, this.chunk.byteOffset, this.chunkLen * 2));
    this.chunkLen = 0;
    return bytes;
  }

  private pushChunkBytes(bytes: Uint8Array): void {
    if (this.ready && this.ws.readyState === SOCKET_OPEN && !this.ended) {
      this.sendAudio(bytes, false);
      return;
    }
    this.pendingChunks.push(bytes);
  }

  private flushOutbound(): void {
    if (!this.ready || this.ws.readyState !== SOCKET_OPEN) return;
    while (this.pendingChunks.length > 0) {
      const bytes = this.pendingChunks.shift()!;
      const isFinalTail = this.ended && !this.commitSent && this.pendingChunks.length === 0;
      if (isFinalTail) this.commitSent = true;
      this.sendAudio(bytes, isFinalTail);
    }
    if (this.ended && !this.commitSent) {
      this.commitSent = true;
      this.sendAudio(new Uint8Array(0), true);
    }
  }

  private sendAudio(bytes: Uint8Array, commit: boolean): void {
    this.ws.send(
      JSON.stringify({
        message_type: "input_audio_chunk",
        audio_base_64: Buffer.from(bytes).toString("base64"),
        commit,
        sample_rate: SAMPLE_RATE,
      }),
    );
  }

  private stage(name: string, fields: Record<string, unknown> = {}): void {
    this.options.callbacks.onStage?.(name, fields);
  }

  private settle(result: Transcript): void {
    if (this.settled) return;
    this.settled = true;
    if (this.openTimer !== undefined) clearTimeout(this.openTimer);
    if (this.finalTimer !== undefined) clearTimeout(this.finalTimer);
    this.openTimer = undefined;
    this.finalTimer = undefined;
    try {
      this.ws.close();
    } catch {
      // Ignore errors while closing a failed or already closed socket.
    }
    this.resolveTurn(result);
  }
}
