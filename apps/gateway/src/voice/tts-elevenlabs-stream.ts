// Bidirectional WebSocket TTS for ElevenLabs: uses `/v1/text-to-dialogue/stream-input` for
// Eleven v3/v4+ models (native inline audio tags and continuous prosody across chunks) and
// `/v1/text-to-speech/{voice_id}/stream-input` for v2/v2.5 models, returning PCM16 mono 16 kHz.
// Callers: `voice/tts-provider.ts`. Seams a test replaces: `openSocket`.

import { config } from "../config";
import { redact, type LiveSocket } from "./stt";
import { openHeaderSocket, type OpenHeaderSocket } from "./stt-elevenlabs-live";
import {
  ELEVENLABS_VOICE_ID,
  elevenLabsSupportsAudioTags,
  resolveElevenLabsModel,
  sentenceLanguage,
} from "./tts-elevenlabs";

/** ElevenLabs Text-to-Dialogue WebSocket endpoint (supports `eleven_v3*` and `eleven_v4*`). */
export const ELEVENLABS_TTD_WS_URL = "wss://api.elevenlabs.io/v1/text-to-dialogue/stream-input";

const SOCKET_OPEN = 1;
const OPEN_TIMEOUT_MS = 10_000;
const DEFAULT_IDLE_FLUSH_MS = 600;

/** WebSocket endpoint for the chosen ElevenLabs model (`v3`/`v4+` dialogue vs `v2/v2.5` TTS). */
export const elevenLabsStreamUrl = (voiceId: string, model: string, languageCode?: string): string => {
  const dialogue = elevenLabsSupportsAudioTags(model);
  const langParam =
    !dialogue && !model.startsWith("eleven_multilingual_v2") && languageCode !== undefined
      ? `&language_code=${encodeURIComponent(languageCode)}`
      : "";
  const query = `model_id=${encodeURIComponent(model)}&output_format=pcm_16000${langParam}`;
  return dialogue
    ? `${ELEVENLABS_TTD_WS_URL}?${query}`
    : `wss://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}/stream-input?${query}`;
};

export type ElevenLabsStreamOptions = {
  apiKey: string;
  model?: string;
  voiceId?: string;
  languageCode?: string;
  idleFlushMs?: number;
  openSocket?: OpenHeaderSocket;
  openTimeoutMs?: number;
  /** Called once per stream when the first audio arrives; no text is passed (k-ttsopen-1). */
  onFirstAudio?(t: { openMs: number; waitMs: number; firstAudioMs: number }): void;
};

type ServerChunk = {
  audio?: unknown;
  isFinal?: unknown;
  is_final?: unknown;
  error?: unknown;
  message?: unknown;
};

/** Small pull-based async queue so WebSocket callbacks wake the generator immediately. */
function createChunkQueue() {
  const items: Uint8Array[] = [];
  let finished = false;
  let failure: unknown;
  let waiter: (() => void) | undefined;
  const wake = () => {
    const resume = waiter;
    waiter = undefined;
    resume?.();
  };
  return {
    push(chunk: Uint8Array) {
      if (finished || failure !== undefined) return;
      items.push(chunk);
      wake();
    },
    end() {
      finished = true;
      wake();
    },
    fail(error: unknown) {
      if (finished || failure !== undefined) return;
      failure = error;
      wake();
    },
    async *values(signal: AbortSignal): AsyncGenerator<Uint8Array> {
      while (true) {
        if (items.length > 0) {
          yield items.shift()!;
          continue;
        }
        if (failure !== undefined) throw failure;
        if (signal.aborted) throw signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
        if (finished) return;
        await new Promise<void>((resolve) => {
          waiter = resolve;
        });
      }
    },
  };
}

/** One WebSocket to the speech engine; a stream holds one at a time (a second only after the vendor closed the first). */
type StreamSession = {
  ws: LiveSocket;
  openStartedAt: number;
  openedAt: number | undefined;
  opened: boolean;
  /** The socket closed on its own (the vendor's idle limit or a drop), not through `closeSocket`. */
  closed: boolean;
  /** Replaced by a newer socket: its events are ignored. */
  discarded: boolean;
  /** Opened before the first text exists: a close or error here is decided when the first text arrives. */
  preText: boolean;
  openReady: Promise<void>;
  openTimer: ReturnType<typeof setTimeout> | undefined;
  rejectOpen: ((err: unknown) => void) | undefined;
};

/** Stream PCM16 mono 16 kHz chunks while pushing incremental text chunks over one WebSocket. */
export async function* synthesizeStream(
  texts: AsyncIterable<string>,
  signal: AbortSignal,
  options: ElevenLabsStreamOptions,
): AsyncGenerator<Uint8Array> {
  const model = resolveElevenLabsModel(config.providers.tts.model, options.model);
  const voiceId = options.voiceId ?? ELEVENLABS_VOICE_ID;
  const dialogue = elevenLabsSupportsAudioTags(model);
  const abortError = (): unknown => signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
  if (signal.aborted) throw abortError();

  const open = options.openSocket ?? openHeaderSocket;
  const queue = createChunkQueue();
  const openTimeoutMs = options.openTimeoutMs ?? OPEN_TIMEOUT_MS;
  const idleFlushMs = options.idleFlushMs ?? DEFAULT_IDLE_FLUSH_MS;
  const textIterator = texts[Symbol.asyncIterator]();

  let session: StreamSession | undefined;
  let closedByClient = false;
  let completed = false;
  let sentText = false;
  let carry: Uint8Array | undefined;
  let idleFlushTimer: ReturnType<typeof setTimeout> | undefined;
  let resolvePumpStop: (() => void) | undefined;
  let abortWait: (() => void) | undefined;
  let firstChunkAt = 0;
  let firstTextAt = 0;
  let audioReported = false;
  const pumpStopPromise = new Promise<"stopped">((resolve) => {
    resolvePumpStop = () => resolve("stopped");
  });
  const waitAborted = new Promise<"aborted">((resolve) => {
    abortWait = () => resolve("aborted");
  });

  const clearIdleFlush = () => {
    if (idleFlushTimer === undefined) return;
    clearTimeout(idleFlushTimer);
    idleFlushTimer = undefined;
  };

  const scheduleIdleFlush = () => {
    clearIdleFlush();
    if (idleFlushMs <= 0 || signal.aborted || closedByClient || completed) return;
    idleFlushTimer = setTimeout(() => {
      idleFlushTimer = undefined;
      if (session === undefined || session.ws.readyState !== SOCKET_OPEN) return;
      if (signal.aborted || closedByClient || completed) return;
      session.ws.send(JSON.stringify(dialogue ? { flush: true } : { text: "", flush: true }));
    }, idleFlushMs);
  };

  const closeSocket = () => {
    closedByClient = true;
    clearIdleFlush();
    resolvePumpStop?.();
    resolvePumpStop = undefined;
    try {
      session?.ws.close();
    } catch {
      // Ignore close errors on an already closed socket.
    }
  };

  const onAbort = () => {
    const err = abortError();
    abortWait?.();
    if (session !== undefined) {
      if (session.openTimer !== undefined) {
        clearTimeout(session.openTimer);
        session.openTimer = undefined;
      }
      session.rejectOpen?.(err);
      session.rejectOpen = undefined;
    }
    clearIdleFlush();
    closeSocket();
    queue.fail(err);
  };

  const connect = (languageCode: string | undefined, preText: boolean): StreamSession => {
    const ws = open(elevenLabsStreamUrl(voiceId, model, languageCode), { "xi-api-key": options.apiKey });
    const sess: StreamSession = {
      ws,
      openStartedAt: performance.now(),
      openedAt: undefined,
      opened: false,
      closed: false,
      discarded: false,
      preText,
      openReady: Promise.resolve(),
      openTimer: undefined,
      rejectOpen: undefined,
    };
    sess.openReady = new Promise<void>((resolve, reject) => {
      sess.rejectOpen = reject;
      sess.openTimer = setTimeout(() => {
        sess.openTimer = undefined;
        sess.rejectOpen = undefined;
        reject(new Error(`elevenlabs tts stream did not open within ${openTimeoutMs} ms`));
      }, openTimeoutMs);

      ws.onopen = () => {
        if (sess.openTimer !== undefined) clearTimeout(sess.openTimer);
        sess.openTimer = undefined;
        sess.rejectOpen = undefined;
        sess.opened = true;
        sess.openedAt = performance.now();
        ws.send(JSON.stringify(dialogue ? { voices: [voiceId] } : { text: " " }));
        resolve();
      };

      ws.onerror = () => {
        if (sess.openTimer !== undefined) clearTimeout(sess.openTimer);
        sess.openTimer = undefined;
        const err = new Error("elevenlabs tts stream websocket error");
        if (!sess.opened) {
          sess.rejectOpen = undefined;
          reject(err);
        }
        if (sess.discarded || sess.preText) return;
        if (!closedByClient && !completed) queue.fail(err);
      };

      ws.onclose = (info) => {
        if (sess.openTimer !== undefined) clearTimeout(sess.openTimer);
        sess.openTimer = undefined;
        sess.closed = true;
        const reason = redact(info.reason ?? "", options.apiKey);
        const err = new Error(`elevenlabs tts stream closed (${info.code ?? 0}${reason ? `: ${reason}` : ""})`);
        if (!sess.opened) {
          sess.rejectOpen = undefined;
          reject(err);
        }
        if (sess.discarded || sess.preText) return;
        if (completed || closedByClient || signal.aborted) queue.end();
        else queue.fail(err);
      };
    });
    sess.openReady.catch(() => {});

    ws.onmessage = (event) => {
      if (sess.discarded) return;
      const raw = typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data);
      let parsed: ServerChunk;
      try {
        parsed = JSON.parse(raw) as ServerChunk;
      } catch {
        // Ignore unparsable control frames unless no completion arrives (D11).
        return;
      }
      if (typeof parsed.audio === "string" && parsed.audio.length > 0) {
        let bytes = new Uint8Array(Buffer.from(parsed.audio, "base64"));
        if (carry) {
          const joined = new Uint8Array(carry.byteLength + bytes.byteLength);
          joined.set(carry, 0);
          joined.set(bytes, carry.byteLength);
          bytes = joined;
          carry = undefined;
        }
        if (bytes.byteLength % 2 === 1) {
          carry = bytes.slice(bytes.byteLength - 1);
          bytes = bytes.subarray(0, bytes.byteLength - 1);
        }
        if (bytes.byteLength > 0) {
          queue.push(bytes);
          if (!audioReported) {
            audioReported = true;
            const now = performance.now();
            const openedAt = sess.openedAt ?? now;
            options.onFirstAudio?.({
              openMs: openedAt - sess.openStartedAt,
              waitMs: Math.max(0, firstChunkAt - openedAt),
              firstAudioMs: now - firstTextAt,
            });
          }
        }
      }
      if ((dialogue ? parsed.is_final : parsed.isFinal) === true) {
        completed = true;
        queue.end();
        closeSocket();
        return;
      }
      if (parsed.audio === undefined && (parsed.error !== undefined || parsed.message !== undefined)) {
        const rawDetail = typeof parsed.message === "string" ? parsed.message : String(parsed.error);
        queue.fail(new Error(`elevenlabs tts stream failed: ${redact(rawDetail, options.apiKey)}`));
        closeSocket();
      }
    };
    return sess;
  };

  const sendTextChunk = (ws: LiveSocket, chunk: string) => {
    if (!sentText) firstTextAt = performance.now();
    sentText = true;
    ws.send(
      JSON.stringify(
        dialogue
          ? { inputs: [{ text: chunk, voice_id: voiceId }] }
          : { text: chunk.endsWith(" ") ? chunk : `${chunk} ` },
      ),
    );
    scheduleIdleFlush();
  };

  signal.addEventListener("abort", onAbort, { once: true });
  let pump: Promise<void> = Promise.resolve();
  try {
    // Two orders. The dialogue model needs no language in its URL and a silent reply can close an open socket without
    // sending text, so its socket opens now and its handshake runs while the mouth writes the first sentence. A v2/v2.5
    // model needs the first chunk's language in the URL, so it opens after the first non-empty chunk, as before; an
    // empty or silent reply then opens no socket.
    let earlyFailure: { error: unknown } | undefined;
    if (dialogue) {
      try {
        session = connect(undefined, true);
      } catch (error) {
        // Raised only when a first chunk arrives, as a failed open is today; dropped when the input ends empty.
        earlyFailure = { error };
      }
    }
    let firstChunk: string | undefined;
    while (true) {
      if (signal.aborted) throw abortError();
      const step = await Promise.race([
        textIterator.next().then((result) => ({ aborted: false as const, result })),
        waitAborted.then(() => ({ aborted: true as const })),
      ]);
      if (step.aborted || signal.aborted) throw abortError();
      if (step.result.done) break;
      if (step.result.value !== "") {
        firstChunk = step.result.value;
        break;
      }
    }
    if (firstChunk === undefined) {
      closeSocket();
      return;
    }
    firstChunkAt = performance.now();
    if (earlyFailure !== undefined) throw earlyFailure.error;

    if (!dialogue) {
      const languageCode = model.startsWith("eleven_multilingual_v2")
        ? undefined
        : (options.languageCode ?? sentenceLanguage(firstChunk));
      session = connect(languageCode, false);
    } else if (session !== undefined && session.opened && (session.closed || session.ws.readyState >= 2)) {
      // The vendor closed the idle early socket: open a new one once, as the later order does.
      const stale = session;
      stale.discarded = true;
      try {
        stale.ws.close();
      } catch {
        // Ignore close errors on an already closed socket.
      }
      session = connect(undefined, false);
    } else if (session !== undefined) {
      session.preText = false;
    }
    const current = session!;
    const first = firstChunk;

    pump = (async () => {
      try {
        const openState = await Promise.race([current.openReady.then(() => "open" as const), pumpStopPromise]);
        if (openState === "stopped" || signal.aborted || closedByClient) return;
        if (current.ws.readyState === SOCKET_OPEN) sendTextChunk(current.ws, first);
        while (!signal.aborted && !closedByClient && current.ws.readyState === SOCKET_OPEN) {
          const step = await Promise.race([
            textIterator.next().then((result) => ({ stopped: false as const, result })),
            pumpStopPromise.then(() => ({ stopped: true as const })),
          ]);
          if (step.stopped || signal.aborted || closedByClient) return;
          if (step.result.done) break;
          const chunk = step.result.value;
          if (chunk === "") continue;
          if (current.ws.readyState !== SOCKET_OPEN) break;
          sendTextChunk(current.ws, chunk);
        }
        clearIdleFlush();
        if (signal.aborted || closedByClient) return;
        if (!sentText) {
          completed = true;
          queue.end();
          closeSocket();
          return;
        }
        if (current.ws.readyState === SOCKET_OPEN) {
          current.ws.send(JSON.stringify(dialogue ? { close_socket: true } : { text: "" }));
        }
      } catch (error) {
        if (!signal.aborted && !closedByClient) queue.fail(error);
      }
    })();

    yield* queue.values(signal);
    await pump;
  } finally {
    signal.removeEventListener("abort", onAbort);
    if (session?.openTimer !== undefined) clearTimeout(session.openTimer);
    clearIdleFlush();
    closeSocket();
    await pump.catch(() => {});
  }
}
