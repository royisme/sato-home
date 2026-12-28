// Proves bidirectional ElevenLabs TTS WebSocket routing: /v1/text-to-dialogue/stream-input for v3/v4+ and /v1/text-to-speech/{voiceId}/stream-input for v2/v2.5, sample-aligned PCM16 decoding, key redaction on errors and clean abort handling (k-voicestream-1).
import { expect, test } from "bun:test";
import type { LiveSocket } from "./stt";
import { ELEVENLABS_VOICE_ID } from "./tts-elevenlabs";
import { ELEVENLABS_TTD_WS_URL, elevenLabsStreamUrl, synthesizeStream } from "./tts-elevenlabs-stream";

class FakeTtsSocket implements LiveSocket {
  readyState = 1;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string | Uint8Array }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null;

  constructor(readonly url: string, readonly headers: Record<string, string>) {}

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code: 1000, reason: "closed" });
  }

  open(): void {
    this.onopen?.();
  }

  receive(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

const KEY = "eleven-stream-secret";

test("selects Text-to-Dialogue WS for v3/v4 models and TTS stream-input WS for v2/v2.5 models", () => {
  expect(elevenLabsStreamUrl("voice-1", "eleven_v4_turbo")).toBe(
    `${ELEVENLABS_TTD_WS_URL}?model_id=eleven_v4_turbo&output_format=pcm_16000`,
  );
  expect(elevenLabsStreamUrl("voice-1", "eleven_v3")).toBe(
    `${ELEVENLABS_TTD_WS_URL}?model_id=eleven_v3&output_format=pcm_16000`,
  );
  expect(elevenLabsStreamUrl("voice-1", "eleven_flash_v2_5")).toBe(
    "wss://api.elevenlabs.io/v1/text-to-speech/voice-1/stream-input?model_id=eleven_flash_v2_5&output_format=pcm_16000",
  );
});

test("v4 streams incremental inputs over Text-to-Dialogue, aligns odd PCM chunks and closes cleanly on is_final", async () => {
  let socket!: FakeTtsSocket;
  const openSocket = (url: string, headers: Record<string, string>) => {
    socket = new FakeTtsSocket(url, headers);
    queueMicrotask(() => {
      socket.open();
      setTimeout(() => {
        socket.receive({ audio: Buffer.from([1, 2, 3]).toString("base64") });
        socket.receive({ audio: Buffer.from([4, 5, 6]).toString("base64") });
        socket.receive({ is_final: true });
      }, 5);
    });
    return socket;
  };

  async function* textDeltas() {
    yield "[whispers] Hello ";
    yield "world.";
  }

  const chunks: number[][] = [];
  for await (const pcm of synthesizeStream(textDeltas(), new AbortController().signal, {
    apiKey: KEY,
    model: "eleven_v4_turbo",
    openSocket,
  })) {
    chunks.push([...pcm]);
  }

  expect(socket.headers).toEqual({ "xi-api-key": KEY });
  expect(socket.sent.map((raw) => JSON.parse(raw))).toEqual([
    { voices: [ELEVENLABS_VOICE_ID] },
    { inputs: [{ text: "[whispers] Hello ", voice_id: ELEVENLABS_VOICE_ID }] },
    { inputs: [{ text: "world.", voice_id: ELEVENLABS_VOICE_ID }] },
    { close_socket: true },
  ]);
  expect(chunks).toEqual([[1, 2], [3, 4, 5, 6]]);
});

test("v2.5 uses the per-voice stream-input protocol with isFinal", async () => {
  let socket!: FakeTtsSocket;
  const openSocket = (url: string, headers: Record<string, string>) => {
    socket = new FakeTtsSocket(url, headers);
    queueMicrotask(() => {
      socket.open();
      setTimeout(() => {
        socket.receive({ audio: Buffer.from([9, 10]).toString("base64"), isFinal: false });
        socket.receive({ isFinal: true });
      }, 5);
    });
    return socket;
  };

  async function* textDeltas() {
    yield "hello";
  }

  const chunks: number[][] = [];
  for await (const pcm of synthesizeStream(textDeltas(), new AbortController().signal, {
    apiKey: KEY,
    model: "eleven_flash_v2_5",
    voiceId: "custom-voice",
    openSocket,
  })) {
    chunks.push([...pcm]);
  }

  expect(socket.url).toContain("/v1/text-to-speech/custom-voice/stream-input");
  expect(socket.url).toContain("&language_code=en");
  expect(socket.sent.map((raw) => JSON.parse(raw))).toEqual([
    { text: " " },
    { text: "hello " },
    { text: "" },
  ]);
  expect(chunks).toEqual([[9, 10]]);
});

test("server error frames reject without leaking the API key", async () => {
  const openSocket = (url: string, headers: Record<string, string>) => {
    const socket = new FakeTtsSocket(url, headers);
    queueMicrotask(() => {
      socket.open();
      socket.receive({ error: "auth", message: `invalid key ${KEY}`, code: 1008 });
    });
    return socket;
  };

  async function* textDeltas() {
    yield "hello";
  }

  let message = "";
  try {
    for await (const _ of synthesizeStream(textDeltas(), new AbortController().signal, {
      apiKey: KEY,
      model: "eleven_v4_turbo",
      openSocket,
    })) {
      // consume
    }
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  expect(message).toContain("invalid key [redacted]");
  expect(message).not.toContain(KEY);
});

test("aborts reject cleanly during handshake and mid-stream even when close does not emit onclose", async () => {
  class SilentCloseSocket extends FakeTtsSocket {
    override close(): void {
      this.readyState = 3;
    }
  }

  // 1. Abort during handshake (socket never opens)
  const acHandshake = new AbortController();
  setTimeout(() => acHandshake.abort("timeout"), 10);
  const consumeHandshake = async () => {
    for await (const _ of synthesizeStream(
      (async function* () { yield "hello"; })(),
      acHandshake.signal,
      { apiKey: KEY, model: "eleven_v4_turbo", openSocket: (url, headers) => new SilentCloseSocket(url, headers) },
    )) {
      // consume
    }
  };
  await expect(consumeHandshake()).rejects.toBe("timeout");

  // 2. Abort after text was sent while awaiting a slow downstream text chunk and audio
  const acMid = new AbortController();
  const openMid = (url: string, headers: Record<string, string>) => {
    const sock = new SilentCloseSocket(url, headers);
    queueMicrotask(() => sock.open());
    return sock;
  };
  async function* slowTexts() {
    yield "first sentence.";
    await new Promise<void>((resolve) => {
      acMid.signal.addEventListener("abort", () => resolve(), { once: true });
    });
  }
  setTimeout(() => acMid.abort("barge-in"), 15);
  const consumeMid = async () => {
    for await (const _ of synthesizeStream(slowTexts(), acMid.signal, {
      apiKey: KEY,
      model: "eleven_v4_turbo",
      openSocket: openMid,
    })) {
      // consume
    }
  };
  await expect(consumeMid()).rejects.toBe("barge-in");
});

test("v2.5 infers zh language_code from first chunk, skips multilingual_v2, and an empty v2.5 stream opens no socket", async () => {
  let opened = 0;
  for await (const _ of synthesizeStream(
    (async function* () {
      yield "";
    })(),
    new AbortController().signal,
    {
      apiKey: KEY,
      model: "eleven_flash_v2_5",
      openSocket: (url, headers) => {
        opened += 1;
        return new FakeTtsSocket(url, headers);
      },
    },
  )) {
    // empty
  }
  expect(opened).toBe(0);

  const openAndFinish = (urlRef: { url: string }, model: string, text: string) =>
    synthesizeStream(
      (async function* () {
        yield text;
      })(),
      new AbortController().signal,
      {
        apiKey: KEY,
        model,
        openSocket: (url, headers) => {
          urlRef.url = url;
          const sock = new FakeTtsSocket(url, headers);
          queueMicrotask(() => {
            sock.open();
            setTimeout(() => sock.receive({ isFinal: true }), 5);
          });
          return sock;
        },
      },
    );

  const zhRef = { url: "" };
  for await (const _ of openAndFinish(zhRef, "eleven_flash_v2_5", "慢慢来。")) {
    // drain
  }
  expect(zhRef.url).toContain("&language_code=zh");

  const multiRef = { url: "" };
  for await (const _ of openAndFinish(multiRef, "eleven_multilingual_v2", "慢慢来。")) {
    // drain
  }
  expect(multiRef.url).not.toContain("language_code=");
});

test("sends idle flush after idleFlushMs pause without closing for TTD and v2.5", async () => {
  const runCase = async (model: string, expectedFlush: unknown) => {
    let sock!: FakeTtsSocket;
    const chunks: number[][] = [];
    for await (const chunk of synthesizeStream(
      (async function* () {
        yield "第一句，";
        await new Promise((resolve) => setTimeout(resolve, 45));
        yield "第二句。";
      })(),
      new AbortController().signal,
      {
        apiKey: KEY,
        model,
        idleFlushMs: 15,
        openSocket: (url, headers) => {
          sock = new FakeTtsSocket(url, headers);
          queueMicrotask(() => sock.open());
          const origSend = sock.send.bind(sock);
          sock.send = (data: string) => {
            origSend(data);
            const msg = JSON.parse(data) as { close_socket?: boolean; text?: string };
            if (msg.close_socket || msg.text === "") {
              sock.receive({ audio: Buffer.from([1, 2]).toString("base64") });
              sock.receive(model === "eleven_v4_turbo" ? { is_final: true } : { isFinal: true });
            }
          };
          return sock;
        },
      },
    )) {
      chunks.push([...chunk]);
    }
    expect(chunks).toEqual([[1, 2]]);
    const frames = sock.sent.map((raw) => JSON.parse(raw));
    expect(frames).toContainEqual(expectedFlush);
    expect(frames[1]).not.toHaveProperty("flush");
  };

  await runCase("eleven_v4_turbo", { flush: true });
  await runCase("eleven_flash_v2_5", { text: "", flush: true });
});

const dialogueOpener = (sockets: FakeTtsSocket[], onOpen?: (sock: FakeTtsSocket, index: number) => void) =>
  (url: string, headers: Record<string, string>) => {
    const sock = new FakeTtsSocket(url, headers);
    const index = sockets.push(sock) - 1;
    queueMicrotask(() => {
      sock.open();
      onOpen?.(sock, index);
    });
    return sock;
  };

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("a dialogue model opens its socket before its first chunk is released (k-ttsopen-1)", async () => {
  // Purpose: proves the early open: the order is open, then first chunk, then text sent.
  const order: string[] = [];
  const sockets: FakeTtsSocket[] = [];
  const open = dialogueOpener(sockets, (sock) => {
    sock.send = (data: string) => {
      sock.sent.push(data);
      if (JSON.parse(data).close_socket) {
        sock.receive({ audio: Buffer.from([1, 2]).toString("base64") });
        sock.receive({ is_final: true });
      }
    };
  });
  const chunks: number[][] = [];
  for await (const pcm of synthesizeStream(
    (async function* () {
      await delay(20);
      order.push("chunk");
      yield "Hello.";
    })(),
    new AbortController().signal,
    {
      apiKey: KEY,
      model: "eleven_v4_turbo",
      openSocket: (url, headers) => {
        order.push("open");
        return open(url, headers);
      },
    },
  )) {
    chunks.push([...pcm]);
  }
  expect(order).toEqual(["open", "chunk"]);
  expect(sockets).toHaveLength(1);
  expect(chunks).toEqual([[1, 2]]);
  expect(sockets[0]!.sent.map((raw) => JSON.parse(raw))).toEqual([
    { voices: [ELEVENLABS_VOICE_ID] },
    { inputs: [{ text: "Hello.", voice_id: ELEVENLABS_VOICE_ID }] },
    { close_socket: true },
  ]);
});

test("an empty or silent dialogue stream closes its socket and sends no text and no close_socket frame (k-ttsopen-1)", async () => {
  // Purpose: proves the early socket is closed by the stream itself, with nothing sent but the voice setup.
  for (const input of [[], [""], ["", ""]]) {
    const sockets: FakeTtsSocket[] = [];
    const out: Uint8Array[] = [];
    for await (const pcm of synthesizeStream(
      (async function* () {
        for (const text of input) yield text;
      })(),
      new AbortController().signal,
      { apiKey: KEY, model: "eleven_v4_turbo", openSocket: dialogueOpener(sockets) },
    )) {
      out.push(pcm);
    }
    expect(out).toEqual([]);
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.readyState).toBe(3);
    for (const raw of sockets[0]!.sent) {
      const frame = JSON.parse(raw);
      expect(frame.inputs).toBeUndefined();
      expect(frame.close_socket).toBeUndefined();
    }
  }
});

test("an early open that fails is raised when the first text arrives and dropped when the input ends empty (k-ttsopen-1)", async () => {
  // Purpose: proves a failed early open surfaces only with text, so the Fish fallback works as before, and leaves no unhandled rejection.
  const failing = (url: string, headers: Record<string, string>) => {
    const sock = new FakeTtsSocket(url, headers);
    sock.readyState = 0;
    queueMicrotask(() => sock.onerror?.());
    return sock;
  };
  const throwing = () => {
    throw new Error("open threw");
  };
  for (const openSocket of [failing, throwing]) {
    const empty: Uint8Array[] = [];
    for await (const pcm of synthesizeStream(
      (async function* () {
        await delay(10);
      })(),
      new AbortController().signal,
      { apiKey: KEY, model: "eleven_v4_turbo", openSocket },
    )) {
      empty.push(pcm);
    }
    expect(empty).toEqual([]);

    const withText = async () => {
      for await (const _ of synthesizeStream(
        (async function* () {
          await delay(10);
          yield "Hello.";
        })(),
        new AbortController().signal,
        { apiKey: KEY, model: "eleven_v4_turbo", openSocket },
      )) {
        // consume
      }
    };
    await expect(withText()).rejects.toThrow();
  }
});

test("a socket closed before the first chunk is opened again once and the text is spoken (k-ttsopen-1)", async () => {
  // Purpose: proves the vendor's idle close before the first text opens one new socket, and the stream does not fail.
  for (const closing of [false, true]) {
    const sockets: FakeTtsSocket[] = [];
    const onSecond = (sock: FakeTtsSocket, index: number) => {
      if (index !== 1) return;
      const origSend = sock.send.bind(sock);
      sock.send = (data: string) => {
        origSend(data);
        if (JSON.parse(data).close_socket) {
          sock.receive({ audio: Buffer.from([7, 8]).toString("base64") });
          sock.receive({ is_final: true });
        }
      };
    };
    const open = dialogueOpener(sockets, onSecond);
    const chunks: number[][] = [];
    for await (const pcm of synthesizeStream(
      (async function* () {
        await delay(10);
        if (closing) sockets[0]!.readyState = 2;
        else sockets[0]!.close();
        yield "Hello.";
      })(),
      new AbortController().signal,
      { apiKey: KEY, model: "eleven_v4_turbo", openSocket: open },
    )) {
      chunks.push([...pcm]);
    }
    expect(sockets).toHaveLength(2);
    expect(chunks).toEqual([[7, 8]]);
    expect(sockets[0]!.sent.some((raw) => JSON.parse(raw).inputs !== undefined)).toBe(false);
    expect(sockets[1]!.sent.map((raw) => JSON.parse(raw))).toEqual([
      { voices: [ELEVENLABS_VOICE_ID] },
      { inputs: [{ text: "Hello.", voice_id: ELEVENLABS_VOICE_ID }] },
      { close_socket: true },
    ]);
  }
});

test("a v2.5 model still opens after its first chunk, with its language in the URL (k-ttsopen-1)", async () => {
  // Purpose: proves the later order stays for models that need the language: no socket before the chunk.
  const order: string[] = [];
  const sockets: FakeTtsSocket[] = [];
  const open = dialogueOpener(sockets, (sock) => {
    setTimeout(() => sock.receive({ isFinal: true }), 5);
  });
  for await (const _ of synthesizeStream(
    (async function* () {
      await delay(15);
      order.push("chunk");
      yield "慢慢来。";
    })(),
    new AbortController().signal,
    {
      apiKey: KEY,
      model: "eleven_flash_v2_5",
      openSocket: (url, headers) => {
        order.push("open");
        return open(url, headers);
      },
    },
  )) {
    // drain
  }
  expect(order).toEqual(["chunk", "open"]);
  expect(sockets[0]!.url).toContain("&language_code=zh");
});

test("onFirstAudio is called once with the three timings, and wait_ms is 0 on a reopened socket (k-ttsopen-1)", async () => {
  // Purpose: proves the first-audio timing: once per stream, three numbers, no text.
  const sockets: FakeTtsSocket[] = [];
  const open = dialogueOpener(sockets, (sock) => {
    const origSend = sock.send.bind(sock);
    sock.send = (data: string) => {
      origSend(data);
      if (JSON.parse(data).close_socket) {
        sock.receive({ audio: Buffer.from([1, 2]).toString("base64") });
        sock.receive({ audio: Buffer.from([3, 4]).toString("base64") });
        sock.receive({ is_final: true });
      }
    };
  });
  const calls: { openMs: number; waitMs: number; firstAudioMs: number }[] = [];
  for await (const _ of synthesizeStream(
    (async function* () {
      await delay(20);
      yield "Hello.";
    })(),
    new AbortController().signal,
    { apiKey: KEY, model: "eleven_v4_turbo", openSocket: open, onFirstAudio: (t) => calls.push(t) },
  )) {
    // drain
  }
  expect(calls).toHaveLength(1);
  const t = calls[0]!;
  expect(Object.keys(t).sort()).toEqual(["firstAudioMs", "openMs", "waitMs"]);
  expect(t.openMs).toBeGreaterThanOrEqual(0);
  expect(t.waitMs).toBeGreaterThan(0);
  expect(t.firstAudioMs).toBeGreaterThanOrEqual(0);

  const reopened: FakeTtsSocket[] = [];
  const reopen = dialogueOpener(reopened, (sock, index) => {
    if (index !== 1) return;
    const origSend = sock.send.bind(sock);
    sock.send = (data: string) => {
      origSend(data);
      if (JSON.parse(data).close_socket) {
        sock.receive({ audio: Buffer.from([1, 2]).toString("base64") });
        sock.receive({ is_final: true });
      }
    };
  });
  const again: { openMs: number; waitMs: number; firstAudioMs: number }[] = [];
  for await (const _ of synthesizeStream(
    (async function* () {
      await delay(10);
      reopened[0]!.close();
      yield "Hello.";
    })(),
    new AbortController().signal,
    { apiKey: KEY, model: "eleven_v4_turbo", openSocket: reopen, onFirstAudio: (x) => again.push(x) },
  )) {
    // drain
  }
  expect(again).toHaveLength(1);
  expect(again[0]!.waitMs).toBe(0);
});
