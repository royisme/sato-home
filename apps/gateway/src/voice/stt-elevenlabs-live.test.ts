// Proves ElevenLabsLiveSttTurn opens /v1/speech-to-text/realtime with xi-api-key in headers, queues audio until session_started, forwards partial transcripts, commits on end(), treats empty commits as silence, and redacts the key on errors (k-voicestream-1).
import { expect, test } from "bun:test";
import type { LiveSocket } from "./stt";
import { ELEVENLABS_STT_LIVE_URL, ElevenLabsLiveSttTurn } from "./stt-elevenlabs-live";

class FakeLiveSocket implements LiveSocket {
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
    this.readyState = 3;
  }

  receive(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

const KEY = "eleven-live-secret-key";

const makeTurn = (overrides: { openTimeoutMs?: number; finalTimeoutMs?: number } = {}) => {
  const sockets: FakeLiveSocket[] = [];
  const interims: string[] = [];
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  const turn = new ElevenLabsLiveSttTurn({
    apiKey: KEY,
    callbacks: {
      onInterim: (text) => void interims.push(text),
      onStage: (stage, fields) => void stages.push({ stage, fields }),
    },
    openSocket: (url, headers) => {
      const socket = new FakeLiveSocket(url, headers);
      sockets.push(socket);
      return socket;
    },
    ...overrides,
  });
  return { turn, socket: sockets[0]!, interims, stages };
};

test("connects with xi-api-key header only, flushes queued chunks after session_started, streams interims and commits on end()", async () => {
  const { turn, socket, interims, stages } = makeTurn();

  expect(socket.url).toBe(
    `${ELEVENLABS_STT_LIVE_URL}?model_id=scribe_v3_live&audio_format=pcm_16000&commit_strategy=manual`,
  );
  expect(socket.url).not.toContain(KEY);
  expect(socket.headers).toEqual({ "xi-api-key": KEY });

  // Audio arriving before session_started is buffered and flushed after handshake.
  turn.send(new Int16Array(1600).fill(7));
  expect(socket.sent).toHaveLength(0);

  socket.receive({ message_type: "session_started", session_id: "s-1", config: {} });
  expect(stages.some((line) => line.stage === "stt_open")).toBe(true);
  expect(socket.sent).toHaveLength(1);
  expect(JSON.parse(socket.sent[0]!)).toMatchObject({
    message_type: "input_audio_chunk",
    commit: false,
    sample_rate: 16000,
  });

  socket.receive({ message_type: "partial_transcript", text: "你好" });
  expect(interims).toEqual(["你好"]);

  // Trailing partial frame (< 100 ms) goes with commit: true on end().
  turn.send(new Int16Array(320).fill(9));
  const pending = turn.end(120);
  expect(socket.sent).toHaveLength(2);
  expect(JSON.parse(socket.sent[1]!)).toMatchObject({
    message_type: "input_audio_chunk",
    commit: true,
    sample_rate: 16000,
  });

  socket.receive({ message_type: "committed_transcript", text: " 你好世界 " });
  expect(await pending).toEqual({ text: "你好世界" });
  expect(socket.readyState).toBe(3);
});

test("an empty committed_transcript is dropped silently without stt_error", async () => {
  const { turn, socket, stages } = makeTurn();
  socket.receive({ message_type: "session_started", session_id: "s-2", config: {} });
  const pending = turn.end(500);
  socket.receive({ message_type: "committed_transcript", text: "   " });

  expect(await pending).toEqual({ empty: "dropped", spokenMs: 500 });
  expect(stages.some((line) => line.stage === "stt_empty")).toBe(true);
  expect(stages.some((line) => line.stage === "stt_error")).toBe(false);
});

test("provider errors and timeouts emit redacted stage lines and drop cleanly", async () => {
  const errCase = makeTurn();
  errCase.socket.receive({ message_type: "auth_error", error: `bad key ${KEY}` });
  expect(await errCase.turn.end(400)).toEqual({ empty: "dropped", spokenMs: 400 });
  const errLine = errCase.stages.find((line) => line.stage === "stt_error");
  expect(errLine?.fields?.message).toBe("bad key [redacted]");
  expect(JSON.stringify(errCase.stages)).not.toContain(KEY);

  const timeoutCase = makeTurn({ finalTimeoutMs: 15 });
  timeoutCase.socket.receive({ message_type: "session_started", session_id: "s-3", config: {} });
  expect(await timeoutCase.turn.end(300)).toEqual({ empty: "dropped", spokenMs: 300 });
  expect(timeoutCase.stages.some((line) => line.stage === "stt_timeout")).toBe(true);
});
