// Proves Gemini Live setup, audio replay on reopen, and final or closed turn handling over fake sockets.
import { expect, test } from "bun:test";
import { STT_MAX_REOPENS, type LiveSocket, SttTurn } from "./stt";

/** A live socket the test drives; nothing here talks to Gemini. */
class FakeSocket implements LiveSocket {
  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string | Uint8Array }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null;

  constructor(readonly url: string) {}

  send(data: string) {
    if (this.readyState !== 1) throw new Error("fake socket send while not open");
    this.sent.push(data);
  }

  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code: 1000, reason: "client close" });
  }

  /** The server accepts the setup. */
  accept() {
    this.readyState = 1;
    this.onopen?.();
    this.receive({ setupComplete: {} });
  }

  receive(message: unknown) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }

  /** The server closes the socket itself, mid-turn. */
  serverClose(code: number) {
    this.readyState = 3;
    this.onclose?.({ code, reason: "server close" });
  }
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** A frame of 20 ms whose every sample is `value`. */
const frame = (value: number) => new Int16Array(320).fill(value);

/** Every PCM16 sample the socket received, in the order it was sent. */
const pcmOf = (socket: FakeSocket): number[] =>
  socket.sent.flatMap((raw) => {
    const message = JSON.parse(raw) as { realtimeInput?: { audio?: { data?: string } } };
    const data = message.realtimeInput?.audio?.data;
    if (data === undefined) return [];
    const bytes = Buffer.from(data, "base64");
    const samples: number[] = [];
    for (let i = 0; i + 1 < bytes.length; i += 2) samples.push(bytes.readInt16LE(i));
    return samples;
  });

/** A turn whose sockets accept on the next microtask; `sockets` collects them in open order. */
const makeTurn = (finalTimeoutMs = 50, model?: string) => {
  const sockets: FakeSocket[] = [];
  const stages: string[] = [];
  const stageFields: (Record<string, unknown> | undefined)[] = [];
  const openSocket = (url: string) => {
    const socket = new FakeSocket(url);
    sockets.push(socket);
    queueMicrotask(() => socket.accept());
    return socket;
  };
  const turn = new SttTurn({
    apiKey: "test-key",
    callbacks: { onInterim: () => {}, onStage: (stage, fields) => { stages.push(stage); stageFields.push(fields); } },
    openSocket,
    finalTimeoutMs,
    model,
  });
  return { turn, sockets, stages, stageFields };
};

test("Gemini opens and logs the model passed to the turn", async () => {
  const { turn, sockets, stages, stageFields } = makeTurn(50, "gemini-picked-live");
  try {
    await tick();
    expect(JSON.parse(sockets[0]!.sent[0]!).setup.model).toBe("models/gemini-picked-live");
    expect(stageFields[stages.indexOf("stt_open")]).toMatchObject({ provider: "google", model: "gemini-picked-live" });
  } finally { turn.close(); }
});

test("a session the server closes mid-turn reopens and the turn still gets one final", async () => {
  const { turn, sockets, stages } = makeTurn();
  await tick();
  turn.send(frame(1));
  sockets[0].serverClose(1000);
  await tick();

  expect(sockets).toHaveLength(2);
  expect(stages).toContain("stt_reopened");
  sockets[1].receive({ serverContent: { inputTranscription: { text: "hello" } } });
  const pending = turn.end(3000);
  sockets[1].receive({ serverContent: { turnComplete: true } });

  expect(await pending).toEqual({ text: "hello" });
});

test("reopened audio keeps the spoken order and every sample", async () => {
  const { turn, sockets } = makeTurn();
  const [one, two, three, four] = [frame(1), frame(2), frame(3), frame(4)];

  turn.send(one);
  turn.send(two);
  await tick(); // socket 1 opens and takes the pre-open frames
  turn.send(three);
  sockets[0].serverClose(1000); // 960 samples never sent: carried to the next session
  await tick();
  turn.send(four);

  const pending = turn.end(3000);
  expect(pcmOf(sockets[0])).toEqual([]);
  expect(pcmOf(sockets[1])).toEqual([...one, ...two, ...three, ...four]);
  expect(pcmOf(sockets[1])).toHaveLength(4 * 320);

  sockets[1].receive({ serverContent: { inputTranscription: { text: "ok" } } });
  sockets[1].receive({ serverContent: { turnComplete: true } });
  expect(await pending).toEqual({ text: "ok" });
});

test("a turnComplete before the end of the turn does not finish it", async () => {
  const { turn, sockets } = makeTurn();
  await tick();
  turn.send(frame(5));
  sockets[0].receive({ serverContent: { turnComplete: true } });

  const pending = turn.end(3000);
  sockets[0].receive({ serverContent: { inputTranscription: { text: "still here" } } });
  sockets[0].receive({ serverContent: { turnComplete: true } });

  expect(await pending).toEqual({ text: "still here" });
});

test("after three reopens a further close reports its reason and ends the turn with what arrived", async () => {
  const { turn, sockets, stages, stageFields } = makeTurn();
  await tick();
  sockets[0].receive({ serverContent: { inputTranscription: { text: "half" } } });
  for (let i = 0; i < STT_MAX_REOPENS; i++) {
    sockets[i].serverClose(1000);
    await tick();
  }
  expect(sockets).toHaveLength(4);

  sockets[3].serverClose(1000);
  expect(await turn.end(3000)).toEqual({ text: "half" });
  expect(stages.filter((stage) => stage === "stt_reopened")).toHaveLength(STT_MAX_REOPENS);
  expect(stageFields[stages.indexOf("stt_error")]?.message).toContain("1000): server close");
});

test("an empty final is dropped silently whatever its length", async () => {
  const { turn } = makeTurn(5);
  expect(await turn.end(1200)).toEqual({ empty: "dropped", spokenMs: 1200 });
});

test("an empty final of 3 s is still dropped: no repeat action", async () => {
  const { turn, stages } = makeTurn(5);
  expect(await turn.end(3000)).toEqual({ empty: "dropped", spokenMs: 3000 });
  expect(stages).toContain("stt_timeout");
  expect(stages).toContain("stt_empty");
});
