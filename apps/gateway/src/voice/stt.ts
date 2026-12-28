// Streaming STT: Gemini Live API, called by sttFactory with the picked Gemini model.
// Protocol: https://ai.google.dev/gemini-api/docs/live-api/live-transcribe
// WebSocket endpoint, setup message, realtimeInput.audio (base64 PCM16 16 kHz),
// realtimeInput.audioStreamEnd to finalize a turn; the server answers with
// serverContent.interimInputTranscription and serverContent.inputTranscription.
//
// One `SttTurn` is one turn, not one socket: it opens a session when the owner starts speaking,
// keeps the frames that arrive while the socket is opening, reopens a session the server closed
// (up to STT_MAX_REOPENS times) with the audio the closed one never sent, and applies the
// empty-final rule of docs/phase-1.md section 6.

import { STT_MODELS } from "../config/model-lists";

const LIVE_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

/** The server wants 100 ms chunks (1600 samples at 16 kHz). */
const CHUNK_SAMPLES = 1600;

/** `WebSocket.OPEN`, without depending on the global for a fake socket. */
const SOCKET_OPEN = 1;

/** How long a turn waits for its final transcript after the audio stream ends. */
export const STT_FINAL_TIMEOUT_MS = 8000;

/** The server may close a session before the owner stops talking; reopen it this many times per turn. */
export const STT_MAX_REOPENS = 3;

const OPEN_TIMEOUT_MS = 15_000;

/** The parts of a WebSocket the transcriber uses; tests pass a fake. */
export interface LiveSocket {
  readyState: number;
  send(data: string): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((event: { data: string | Uint8Array }) => void) | null;
  onerror: (() => void) | null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null;
}

export type OpenSocket = (url: string) => LiveSocket;

// boundary: the real WebSocket narrowed to the LiveSocket subset we use
const defaultOpenSocket: OpenSocket = (url) => new WebSocket(url) as unknown as LiveSocket;

export interface TranscriberCallbacks {
  onOpen(): void;
  onInterim(text: string): void;
  onFinal(text: string): void;
  onError(message: string): void;
  /** The server finished its segment; the turn ignores this until it sent `audioStreamEnd`. */
  onTurnComplete(): void;
  onClose(info: { code?: number; reason?: string }): void;
}

/** Never let the API key reach a log line or an error message. */
export function redact(text: string, secret: string): string {
  return secret === "" ? text : text.split(secret).join("[redacted]");
}

/** One live session: one socket, the 100 ms chunking, and the audio it never sent. */
export class LiveTranscriber {
  private ws?: LiveSocket;
  private readonly chunk = new Int16Array(CHUNK_SAMPLES);
  private chunkLen = 0;
  /** Frames accepted while the socket was closed; the next session gets them. */
  private readonly held: Int16Array[] = [];
  private opened = false;
  private closed = false;

  constructor(
    private readonly apiKey: string,
    private readonly callbacks: TranscriberCallbacks,
    private readonly openSocket: OpenSocket = defaultOpenSocket,
    private readonly model: string = STT_MODELS[1].model,
  ) {}

  /** Open the live session and wait for the setup to be accepted. */
  async open(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const ws = this.openSocket(`${LIVE_URL}?key=${this.apiKey}`);
      this.ws = ws;
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error("live transcription session did not open within 15 s"));
      }, OPEN_TIMEOUT_MS);
      ws.onopen = () => {
        ws.send(
          JSON.stringify({
            setup: {
              model: `models/${this.model}`,
              generationConfig: { responseModalities: ["TEXT"] },
              inputAudioTranscription: { languageCodes: [] },
            },
          }),
        );
      };
      ws.onmessage = (event) => {
        const raw = typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data);
        let parsed: {
          setupComplete?: unknown;
          serverContent?: {
            interimInputTranscription?: { text?: string };
            inputTranscription?: { text?: string };
            turnComplete?: boolean;
            generationComplete?: boolean;
          };
          error?: { message?: string; code?: number };
        };
        try {
          parsed = JSON.parse(raw);
        } catch {
          this.callbacks.onError(`unparsable live message: ${redact(raw.slice(0, 200), this.apiKey)}`);
          return;
        }
        if (parsed.error) {
          this.callbacks.onError(`live api error: ${redact(parsed.error.message ?? "unknown", this.apiKey)}`);
          return;
        }
        if (parsed.setupComplete !== undefined && !this.opened) {
          this.opened = true;
          clearTimeout(timer);
          this.callbacks.onOpen();
          resolve();
          return;
        }
        const content = parsed.serverContent;
        if (content?.interimInputTranscription?.text) this.callbacks.onInterim(content.interimInputTranscription.text);
        if (content?.inputTranscription?.text) this.callbacks.onFinal(content.inputTranscription.text);
        if (content?.turnComplete || content?.generationComplete) this.callbacks.onTurnComplete();
      };
      ws.onerror = () => {
        clearTimeout(timer);
        reject(new Error(`live transcription websocket error at ${redact(LIVE_URL, this.apiKey)}`));
      };
      ws.onclose = (event) => {
        clearTimeout(timer);
        this.closed = true;
        if (!this.opened) reject(new Error("live transcription websocket closed before setup completed"));
        this.callbacks.onClose({ code: event.code, reason: event.reason });
      };
    });
  }

  /** Send PCM16 mono 16 kHz; the session buffers it into 100 ms chunks. */
  send(pcm: Int16Array) {
    if (!this.ws || this.ws.readyState !== SOCKET_OPEN) {
      // The server closed mid-turn: keep the audio so the next session still hears it.
      this.held.push(pcm.slice());
      return;
    }
    let offset = 0;
    while (offset < pcm.length) {
      const room = CHUNK_SAMPLES - this.chunkLen;
      const take = Math.min(room, pcm.length - offset);
      this.chunk.set(pcm.subarray(offset, offset + take), this.chunkLen);
      this.chunkLen += take;
      offset += take;
      if (this.chunkLen === CHUNK_SAMPLES) this.flush();
    }
  }

  /** Ask the server to finalize the current utterance. */
  endStream() {
    if (!this.ws || this.ws.readyState !== SOCKET_OPEN) return;
    this.flush();
    this.ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
  }

  close() {
    if (this.closed || !this.ws) return;
    this.closed = true;
    this.ws.close();
  }

  /**
   * Samples accepted but never sent, oldest first: the 100 ms chunk that did not fill, then the
   * frames that arrived while the socket was closed. A session that closes mid-turn hands them
   * to the next one, so a reopen loses no audio and keeps the order it was spoken in.
   */
  unsent(): Int16Array {
    const total = this.chunkLen + this.held.reduce((count, frame) => count + frame.length, 0);
    const out = new Int16Array(total);
    out.set(this.chunk.subarray(0, this.chunkLen), 0);
    let offset = this.chunkLen;
    for (const frame of this.held) {
      out.set(frame, offset);
      offset += frame.length;
    }
    return out;
  }

  private flush() {
    if (this.chunkLen === 0) return;
    const bytes = Buffer.from(this.chunk.buffer, this.chunk.byteOffset, this.chunkLen * 2);
    this.ws?.send(
      JSON.stringify({
        realtimeInput: { audio: { data: bytes.toString("base64"), mimeType: "audio/pcm;rate=16000" } },
      }),
    );
    this.chunkLen = 0;
  }
}

/** What one turn produced; the caller decides what to say. */
export type Transcript =
  | { text: string }
  /**
   * Nothing came back: silence, echo or noise. It is always dropped — never a repeat request and
   * never a model call — whatever the utterance length was (f-quiet).
   */
  | { empty: "dropped"; spokenMs: number };

export interface SttCallbacks {
  onInterim(text: string): void;
  /** One stage line by name: stt_open, stt_closed, stt_reopened, stt_timeout, stt_empty, stt_error. */
  onStage?(stage: string, fields?: Record<string, unknown>): void;
}

/** What a caller needs of one transcription session; the real one is `SttTurn`. */
export type SttTurnLike = Pick<SttTurn, "send" | "end" | "close">;

export type SttTurnOptions = {
  apiKey: string;
  model?: string;
  callbacks: SttCallbacks;
  /** Tests pass a fake socket factory. */
  openSocket?: OpenSocket;
  finalTimeoutMs?: number;
};

/** One turn's transcription: one session at a time, reopened when the server closes it. */
export class SttTurn {
  private transcriber?: LiveTranscriber;
  private opened = false;
  private ended = false;
  private resolved = false;
  private reopens = 0;
  /** Frames captured while no session is open yet. */
  private readonly pending: Int16Array[] = [];
  /** Final transcript pieces of this turn, in arrival order. */
  private readonly pieces: string[] = [];
  private readonly done: Promise<void>;
  private resolve!: () => void;
  private readonly openSocket: OpenSocket;
  private readonly finalTimeoutMs: number;

  constructor(private readonly options: SttTurnOptions) {
    this.openSocket = options.openSocket ?? defaultOpenSocket;
    this.finalTimeoutMs = options.finalTimeoutMs ?? STT_FINAL_TIMEOUT_MS;
    this.done = new Promise((resolve) => {
      this.resolve = resolve;
    });
    this.openSession();
  }

  /** Frames of this turn, in the order they were spoken; kept until a session is open. */
  send(pcm: Int16Array) {
    if (this.resolved || this.ended) return;
    if (!this.opened) {
      this.pending.push(pcm);
      return;
    }
    this.transcriber?.send(pcm);
  }

  /**
   * End the audio stream and resolve with the turn's transcript once the final arrives or the
   * wait times out. `spokenMs` is the utterance length the empty-final rule needs.
   */
  async end(spokenMs: number): Promise<Transcript> {
    this.ended = true;
    if (this.opened) this.transcriber?.endStream();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        this.stage("stt_timeout", { spoken_ms: spokenMs });
        this.finish();
        resolve();
      }, this.finalTimeoutMs);
    });
    try {
      await Promise.race([this.done, timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    const text = joinPieces(this.pieces).trim();
    if (text !== "") return { text };
    this.stage("stt_empty", { spoken_ms: spokenMs, action: "dropped" });
    return { empty: "dropped", spokenMs };
  }

  /** Drop the turn: late pieces are ignored and the session is closed. */
  close() {
    this.finish();
  }

  /** Open a session for this turn (again, after a server close) and feed it the buffered frames. */
  private openSession() {
    this.opened = false;
    const createdAt = Date.now();
    const model = this.options.model ?? STT_MODELS[1].model;
    const transcriber = new LiveTranscriber(
      this.options.apiKey,
      {
        onOpen: () => {
          this.opened = true;
          this.stage("stt_open", { provider: "google", model, ms_to_open: Date.now() - createdAt, reopens: this.reopens });
          const buffered = this.pending.splice(0);
          for (const frame of buffered) transcriber.send(frame);
          if (this.ended && !this.resolved) transcriber.endStream();
        },
        onInterim: (text) => {
          if (!this.resolved) this.options.callbacks.onInterim(text);
        },
        onFinal: (text) => {
          if (!this.resolved) this.pieces.push(text);
        },
        onTurnComplete: () => {
          // The server can finish its segment while the owner is still speaking: keep the session.
          if (this.ended) this.finish();
        },
        onError: (message) => this.stage("stt_error", { message }),
        onClose: (info) => {
          if (this.resolved) return;
          const reason = info.reason === undefined ? undefined : redact(info.reason, this.options.apiKey);
          this.stage("stt_closed", { code: info.code, reason });
          if (this.ended || this.reopens >= STT_MAX_REOPENS) {
            // The open() rejection is ignored once the turn finishes; fallback needs this signal (d-sttpick-2).
            this.stage("stt_error", { message: `live transcription websocket closed (${info.code ?? "no code"}): ${reason ?? "no reason"}` });
            this.finish();
            return;
          }
          this.reopens++;
          // Frames the closed session never sent (a partial 100 ms chunk, audio after the socket
          // died) go first, so the next session does not lose the middle of a word.
          const held = transcriber.unsent();
          if (held.length > 0) this.pending.unshift(held);
          this.stage("stt_reopened", { code: info.code, reason, reopens: this.reopens });
          this.openSession();
        },
      },
      this.openSocket,
      model,
    );
    this.transcriber = transcriber;
    transcriber.open().catch((error) => {
      if (this.transcriber !== transcriber || this.resolved) return;
      this.stage("stt_error", { message: error instanceof Error ? error.message : String(error) });
      this.finish();
    });
  }

  private stage(name: string, fields: Record<string, unknown> = {}) {
    this.options.callbacks.onStage?.(name, fields);
  }

  /** Resolve the turn with everything collected so far and close its session. */
  private finish() {
    if (this.resolved) return;
    this.resolved = true;
    this.transcriber?.close();
    this.resolve();
  }
}

/** Join transcript pieces of one turn; Latin words split by the server stay readable. */
function joinPieces(pieces: string[]): string {
  return pieces.reduce((text, piece) => {
    if (text === "") return piece;
    const needsSpace = /[A-Za-z0-9]$/.test(text) && /^[A-Za-z0-9]/.test(piece);
    return needsSpace ? `${text} ${piece}` : text + piece;
  }, "");
}
