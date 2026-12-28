// The m1 harness: fakes for STT, TTS and the conversation, a clock the test advances, and a page
// simulated on the real gateway. Caller: test/m1.test.ts. Nothing here reaches a provider.
//
// The simulated page is a WebSocket client that sends PCM frames and answers audio the way
// src/channels/page/page.html does: `[u32 generation][u32 utteranceId][u32 seq][pcm16]` frames, a
// `playback_ack` every 100 ms with the integer ms rounded up and a final ack at the end, frames of a
// generation older than the last `stop_playback` dropped and never counted as played, and
// `ack{notificationId}` for each notification of an announcement that played out.

import { MockTaskController } from "../src/agent/mock-tasks";
import type { Conversation } from "../src/agent/conversation";
import { turnStream } from "../src/agent/conversation-fixture";
import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { config } from "../src/config";
import { openDb, type OpenedDb } from "../src/db/open";
import { createOwnerTurns, type OwnerTurns } from "../src/owner-turn";
import { createIntake, type Intake } from "../src/coordinator/intake";
import { createJournal } from "../src/coordinator/journal";
import { telegramChannel } from "../src/channels/telegram/telegram-tags";
import { startVoiceLoop, type VoiceLoop } from "../src/voice-loop";
import type { Notification } from "../src/types";
import { tokenInPage } from "../src/channels/page/gateway";
import type { PlaybackAck } from "../src/voice/playback";
import type { SttCallbacks, Transcript } from "../src/voice/stt";
import type { Clock } from "../src/voice/turn";
import type { SttTurnLike } from "../src/voice/stt";

/** 20 ms of PCM16 mono 16 kHz, the frame the page and the gateway send. */
const FRAME_SAMPLES = 320;
const FRAME_MS = 20;
/** PCM16 mono 16 kHz is 32000 bytes per second, so 32 bytes per millisecond. */
const BYTES_PER_MS = 32;
/** Frame header: generation, utterance id, sequence, each a big-endian u32. */
const HEADER_BYTES = 12;
/** The page acks playback every 100 ms, as page.html does. */
const ACK_INTERVAL_MS = 100;

const KEYS = { GEMINI_API_KEY: "gemini-test-key", FISH_AUDIO_API_KEY: "fish-test-key" };

/** Let real work (WebSocket delivery, promises) run while the fake clock stands still. */
async function settleIo(): Promise<void> {
  for (let i = 0; i < 2; i++) await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

type Timer = { at: number; seq: number; callback: () => void; cancelled: boolean };

/**
 * The clock the voice modules and the page share: `advance` runs every due timer in time order and
 * drains real work between them, so websocket traffic and promises catch up at each instant.
 */
export class FakeClock implements Clock {
  private time: number;
  private seq = 0;
  private timers: Timer[] = [];

  constructor(start = "2026-11-05T15:00:00.000Z") {
    this.time = Date.parse(start);
  }

  now(): number {
    return this.time;
  }

  setTimer(callback: () => void, ms: number): unknown {
    const timer: Timer = { at: this.time + ms, seq: this.seq++, callback, cancelled: false };
    this.timers.push(timer);
    return timer;
  }

  clearTimer(handle: unknown): void {
    if (typeof handle === "object" && handle !== null) (handle as Timer).cancelled = true;
  }

  async advance(ms: number): Promise<void> {
    // Timers are often scheduled by a promise that has not run yet: let it schedule at this instant.
    await settleIo();
    const until = this.time + ms;
    for (let step = 0; step < 20_000; step++) {
      const due = this.timers
        .filter((timer) => !timer.cancelled && timer.at <= until)
        .sort((a, b) => a.at - b.at || a.seq - b.seq)[0];
      if (due === undefined) break;
      this.timers = this.timers.filter((timer) => timer !== due);
      this.time = Math.max(this.time, due.at);
      due.callback();
      await settleIo();
    }
    this.time = until;
    await settleIo();
  }
}

/** One scripted transcription of a spoken turn. */
export type FakeStt = {
  /** The transcript of the next spoken turn; a turn with no script is an empty final. */
  say(...transcripts: string[]): void;
  /** An interim transcript of the newest session, as a recognizer sends while the owner speaks. */
  interim(text: string): void;
  /** Every session the Turn opened, in order, with the frames it was fed. */
  sessions: { frames: Int16Array[]; ended: boolean }[];
  /** The interface `startVoiceLoop` takes: one session per spoken turn. */
  create(callbacks: SttCallbacks): SttTurnLike;
};

export function fakeStt(): FakeStt {
  const queue: Transcript[] = [];
  const sessions: FakeStt["sessions"] = [];
  let latest: SttCallbacks | undefined;
  return {
    say: (...transcripts) => {
      for (const text of transcripts) queue.push({ text });
    },
    interim: (text) => latest?.onInterim(text),
    sessions,
    create(callbacks) {
      latest = callbacks;
      const session = { frames: [] as Int16Array[], ended: false };
      sessions.push(session);
      return {
        send: (pcm) => {
          session.frames.push(pcm);
        },
        end: async (spokenMs) => {
          session.ended = true;
          callbacks.onStage?.("fake_stt_end", { spoken_ms: spokenMs });
          const scripted = queue.shift();
          if (scripted !== undefined) return scripted;
          return { empty: "dropped", spokenMs };
        },
        close: () => {
          session.ended = true;
        },
      };
    },
  };
}

/** One chunk of scripted TTS audio; `delayMs` is a pause on the fake clock before it is yielded. */
export type TtsChunk = { bytes?: number; delayMs?: number };

export type FakeTts = {
  /** The chunks of the next TTS call for this exact sentence; any other sentence takes the default. */
  script(text: string, chunks: TtsChunk[]): void;
  defaultChunks(chunks: TtsChunk[]): void;
  /** One entry per TTS call, in order, with the fake-clock time the call started. */
  calls: { text: string; at: number }[];
  /** The text of every TTS call, in order. */
  texts: string[];
  synthesize(text: string, signal: AbortSignal): AsyncIterable<Uint8Array>;
};

export function fakeTts(clock: FakeClock): FakeTts {
  const scripts = new Map<string, TtsChunk[]>();
  const calls: FakeTts["calls"] = [];
  let fallback: TtsChunk[] = [{ bytes: 320 }];
  return {
    script: (text, chunks) => void scripts.set(text, chunks),
    defaultChunks: (chunks) => {
      fallback = chunks;
    },
    calls,
    async *synthesize(text, signal) {
      calls.push({ text, at: clock.now() });
      for (const chunk of scripts.get(text) ?? fallback) {
        if (chunk.delayMs !== undefined && chunk.delayMs > 0) await sleepAbortable(clock, chunk.delayMs, signal);
        if (signal.aborted) return;
        yield new Uint8Array(chunk.bytes ?? 320);
      }
    },
    get texts(): string[] {
      return calls.map((call) => call.text);
    },
  };
}

/** Wait on the fake clock, and wake early when the TTS request is aborted (`speakSentence` checks). */
function sleepAbortable(clock: FakeClock, ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = clock.setTimer(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clock.clearTimer(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** The conversation faked at its interface: scripted deltas, recorded submits and announcements. */
export type FakeConversation = {
  conversation: Conversation;
  /** Every user input submitted, with the heard note the barge-in path carried. */
  submits: { text: string; heard?: string }[];
  /** Every batch the scheduler asked to announce. */
  announcements: Notification[][];
  /** The deltas of the next submit; no script means an empty reply and no TTS call. */
  reply(...deltas: string[]): void;
  /** The deltas of the next announcement; no script reads the batch's texts. */
  announceReply(...deltas: string[]): void;
  /** How many times the barge-in path called `abort`. */
  aborts: number;
  /** The next submit never ends (a reply in flight). */
  hangNext(): void;
  /** The notes of every `reset` call (s-tg-11). */
  resets: (string | undefined)[];
  /** How many times `compact` was called. */
  compacts: number;
};

export function fakeConversation(): FakeConversation {
  const submits: FakeConversation["submits"] = [];
  const announcements: Notification[][] = [];
  const replies: string[][] = [];
  const announceReplies: string[][] = [];
  let aborts = 0;
  let hang = false;
  let compacts = 0;
  const resets: (string | undefined)[] = [];
  const conversation: Conversation = {
    submit(text, options) {
      submits.push(options?.heard === undefined ? { text } : { text, heard: options.heard });
      const deltas = replies.shift() ?? [];
      const hangs = hang;
      hang = false;
      return turnStream((async function* () {
        if (hangs) await new Promise<never>(() => {});
        for (const delta of deltas) yield delta;
      })());
    },
    lastOwnerChannel() {
      return undefined;
    },
    event() {
      throw new Error("the fake conversation has no host event");
    },
    announce(batch) {
      const deltas = announceReplies.shift() ?? [batch.map((item) => item.text).join(" ")];
      return turnStream((async function* () {
        // As the real conversation: nothing is spent until the stream is read.
        announcements.push(batch);
        for (const delta of deltas) yield delta;
      })());
    },
    abort() {
      aborts++;
      return Promise.resolve();
    },
    // As the real `interrupt` with no tool call in flight (agent/conversation.ts): it is `abort()`.
    interrupt() {
      aborts++;
      return Promise.resolve("stopped");
    },
    // This fake starts no task: the contact task needs a real harness (r-b).
    async startTask() {
      throw new Error("the fake conversation starts no task");
    },
    // The persona path of p-a: this fake keeps no agent, so the calls only have to be there.
    configure: () => Promise.resolve(),
    reset: (note) => {
      resets.push(note);
      return Promise.resolve();
    },
    rotating: () => false,
    busy: () => false,
    setModel: async () => {},
    model: async () => undefined,
    compact: async () => {
      compacts += 1;
      return { outcome: "rotated", beforeTokens: 1200, afterTokens: 300 };
    },
    instructions: () => Promise.resolve(undefined),
    deferredNames: async () => [],
    // The dream pass reads no entries here: this fake keeps no transcript.
    readEntries: async () => ({ entries: [], cursor: "" }),
    resume: () => {},
    close: () => Promise.resolve(),
  };
  return {
    conversation,
    submits,
    announcements,
    reply: (...deltas) => {
      replies.push(deltas);
    },
    announceReply: (...deltas) => {
      announceReplies.push(deltas);
    },
    get aborts() {
      return aborts;
    },
    hangNext: () => {
      hang = true;
    },
    resets,
    get compacts() {
      return compacts;
    },
  };
}

type Message = Record<string, unknown>;

/** One audio frame the page received, with the bytes it can feed back after a stop. */
export type PageAudio = {
  generation: number;
  utteranceId: number;
  seq: number;
  bytes: number;
  frame: Uint8Array;
};

export type PageSpeech = { loudMs?: number; amplitude?: number };

export type SimulatedPage = {
  ws: WebSocket;
  /** Every JSON message the server sent, in order. */
  received: Message[];
  /** Every audio frame the page received, including ones it then dropped. */
  audio: PageAudio[];
  /** Every ack the page sent, in order, only ever growing per utterance. */
  acks: PlaybackAck[];
  /** Every notification id the page acknowledged, in order (a played-out announcement, or a click). */
  notificationAcks: string[];
  /** Frames of an older generation the page dropped after a stop. */
  dropped: number;
  /** The generation the last `stop_playback` set; older frames are dropped. */
  playGeneration: number;
  /** The close code the server sent, once the socket has closed; `null` while it is open. */
  closeCode: number | null;
  /** Total ms acked for one utterance. */
  playedFor(utteranceId: number): number;
  /** Send one 20 ms PCM16 frame; `amplitude` 0 is silence. */
  sendPcm(amplitude: number): void;
  /** The owner speaks: loud frames, each 20 ms of fake time, without ending the turn. */
  beginSpeech(options?: PageSpeech): Promise<void>;
  /**
   * The owner stops: the fake clock jumps past the VAD's end-of-turn silence and one silent frame
   * ends the turn at that instant.
   */
  endSpeech(): Promise<void>;
  /** One whole spoken turn: the loud frames, then the end-of-turn silence. */
  speak(options?: PageSpeech): Promise<void>;
  /** Feed bytes as if they came off the socket; the stale-generation check calls this directly. */
  deliver(bytes: Uint8Array): void;
  ackNotification(notificationId: string): void;
  /** The page's stop button. */
  sendStop(): void;
  until(check: () => boolean, label?: string): Promise<void>;
  close(): void;
};

type PlayChunk = { startAt: number; ms: number };
type Play = {
  generation: number;
  utteranceId: number;
  endAt: number;
  ms: number;
  acked: number;
  doneMs: number;
  chunks: PlayChunk[];
  timer?: unknown;
};

const asBytes = (data: unknown): Uint8Array =>
  data instanceof Uint8Array ? data : new Uint8Array(data as ArrayBuffer);

/** Bun's client can set the Origin header the way a page does; the DOM typings shadow its type. */
const Client = WebSocket as unknown as new (
  url: string,
  options: { headers: Record<string, string> },
) => WebSocket;

/** Open a page against the real gateway, with the token the served HTML carries. */
export async function openPage(clock: FakeClock, loop: VoiceLoop): Promise<SimulatedPage> {
  const base = `http://127.0.0.1:${loop.port}`;
  const html = await (await fetch(`${base}/`)).text();
  const token = tokenInPage(html);
  if (token === undefined) throw new Error("the served page carries no token");
  const ws = new Client(`ws://127.0.0.1:${loop.port}/ws?token=${encodeURIComponent(token)}`, {
    headers: { origin: base },
  });
  ws.binaryType = "arraybuffer";

  const received: Message[] = [];
  const audio: PageAudio[] = [];
  const acks: PlaybackAck[] = [];
  const notificationAcks: string[] = [];
  const played = new Map<number, number>();
  let dropped = 0;
  let playGeneration = 0;
  let nextStart = 0;
  let current: Play | null = null;
  /** The announcements of the utterance being played, from the `announcement` message (page.html). */
  let announcement: { utteranceId: number; ids: string[] } | null = null;
  let closeCode: number | null = null;

  const send = (message: Record<string, unknown>) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
  };

  const sendAck = (play: Play, ms: number) => {
    if (ms <= play.acked) return;
    play.acked = ms;
    played.set(play.utteranceId, ms);
    const ack: PlaybackAck = {
      generation: play.generation,
      utteranceId: play.utteranceId,
      playedMs: ms,
    };
    acks.push(ack);
    send({ type: "playback_ack", ...ack });
  };

  /** An announcement that played out is acknowledged: `ack{notificationId}` for each of its ids. */
  const acknowledgeAnnouncement = (play: Play) => {
    if (announcement === null || announcement.utteranceId !== play.utteranceId) return;
    for (const notificationId of announcement.ids) {
      notificationAcks.push(notificationId);
      send({ type: "ack", notificationId });
    }
    announcement = null;
  };

  /** The chunks of this utterance that have played, each from its own start time (page.html). */
  const playedMs = (play: Play, now: number): number => {
    let playedMs = play.doneMs;
    for (const chunk of play.chunks) {
      playedMs += Math.min(chunk.ms, Math.max(0, now - chunk.startAt));
    }
    return Math.min(play.ms, playedMs);
  };

  const tick = (play: Play) => {
    if (current !== play) return;
    const now = clock.now();
    while (play.chunks.length > 0) {
      const chunk = play.chunks[0]!;
      if (now < chunk.startAt + chunk.ms) break;
      play.doneMs += chunk.ms;
      play.chunks.shift();
    }
    if (now >= play.endAt) {
      sendAck(play, Math.ceil(play.ms));
      acknowledgeAnnouncement(play);
      return;
    }
    sendAck(play, Math.ceil(playedMs(play, now)));
    play.timer = clock.setTimer(() => tick(play), ACK_INTERVAL_MS);
  };

  const scheduleTick = (play: Play) => {
    if (play.timer !== undefined) return;
    play.timer = clock.setTimer(() => tick(play), ACK_INTERVAL_MS);
  };

  const stopPlayback = (generation: number) => {
    playGeneration = generation;
    if (current !== null && current.timer !== undefined) clock.clearTimer(current.timer);
    current = null;
    nextStart = 0;
  };

  const deliver = (bytes: Uint8Array) => {
    const frame = asBytes(bytes).slice();
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    const generation = view.getUint32(0);
    const utteranceId = view.getUint32(4);
    const seq = view.getUint32(8);
    const pcmBytes = frame.byteLength - HEADER_BYTES;
    audio.push({ generation, utteranceId, seq, bytes: pcmBytes, frame });
    if (generation < playGeneration) {
      dropped++;
      return;
    }
    playGeneration = generation;
    if (pcmBytes <= 0) return;

    const ms = pcmBytes / BYTES_PER_MS;
    const startAt = Math.max(clock.now() + 10, nextStart);
    if (current === null || current.utteranceId !== utteranceId || current.generation !== generation) {
      // A new utterance starts its own timeline; the old one is acked whole (page.html).
      if (current !== null) {
        if (current.timer !== undefined) clock.clearTimer(current.timer);
        sendAck(current, Math.ceil(current.ms));
      }
      current = { generation, utteranceId, endAt: startAt, ms: 0, acked: 0, doneMs: 0, chunks: [] };
    }
    nextStart = startAt + ms;
    current.endAt = nextStart;
    current.ms += ms;
    current.chunks.push({ startAt, ms });
    scheduleTick(current);
  };

  ws.addEventListener("message", (event) => {
    const data = event.data;
    if (typeof data === "string") {
      const message = JSON.parse(data) as Message;
      received.push(message);
      if (message.type === "stop_playback") stopPlayback(message.generation as number);
      else if (message.type === "announcement") {
        announcement = { utteranceId: message.utteranceId as number, ids: message.ids as string[] };
      }
      return;
    }
    deliver(asBytes(data));
  });

  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve());
    ws.addEventListener("error", () => reject(new Error("the upgrade was refused")));
  });
  // The socket can still drop (a restart): the page reconnects and the code is kept for the test.
  ws.addEventListener("close", (event: CloseEvent) => {
    closeCode = event.code;
  });

  const page: SimulatedPage = {
    ws,
    received,
    audio,
    acks,
    notificationAcks,
    get dropped() {
      return dropped;
    },
    get playGeneration() {
      return playGeneration;
    },
    get closeCode() {
      return closeCode;
    },
    playedFor: (utteranceId) => played.get(utteranceId) ?? 0,
    sendPcm(amplitude) {
      if (ws.readyState !== WebSocket.OPEN) return;
      const bytes = new Uint8Array(FRAME_SAMPLES * 2);
      const view = new DataView(bytes.buffer);
      for (let i = 0; i < FRAME_SAMPLES; i++) view.setInt16(i * 2, amplitude, true);
      ws.send(bytes);
    },
    async beginSpeech(options = {}) {
      const loudMs = options.loudMs ?? 200;
      const amplitude = options.amplitude ?? 12_000;
      for (let sent = 0; sent < loudMs; sent += FRAME_MS) {
        page.sendPcm(amplitude);
        // The frame reaches the server at this instant, then the clock moves on 20 ms.
        await settleIo();
        await clock.advance(FRAME_MS);
      }
    },
    async endSpeech() {
      // Past the 700 ms of silence the VAD wants; one silent frame at that instant ends the turn.
      await clock.advance(720);
      page.sendPcm(0);
      await settleIo();
      await clock.advance(FRAME_MS);
    },
    async speak(options = {}) {
      await page.beginSpeech(options);
      await page.endSpeech();
    },
    deliver,
    ackNotification(notificationId) {
      notificationAcks.push(notificationId);
      send({ type: "ack", notificationId });
    },
    sendStop() {
      send({ type: "stop" });
    },
    async until(check, label = "the page's condition") {
      for (let i = 0; i < 800; i++) {
        if (check()) return;
        await new Promise<void>((resolve) => setTimeout(resolve, 5));
      }
      throw new Error(`timed out waiting for ${label}`);
    },
    close() {
      ws.close();
    },
  };
  return page;
}

export type StageLine = { stage: string; fields?: Record<string, unknown> };

/**
 * The owner turns `run.ts` builds once (d-peers-1), over a test's database, conversation and clock:
 * a test hands the same value to `startVoiceLoop` and, where it starts one, `startTelegramChannel`.
 */
export function testOwnerTurns(options: {
  conversation: Conversation;
  clock?: Clock;
  onOwnerTurn?: () => Promise<void>;
  onStage?: (stage: string, fields?: Record<string, unknown>) => void;
}): OwnerTurns {
  const clock = options.clock;
  return createOwnerTurns({
    conversation: options.conversation,
    timeZone: config.quietHours.timeZone,
    ...(clock === undefined ? {} : { now: () => new Date(clock.now()) }),
    ...(options.onOwnerTurn === undefined ? {} : { onOwnerTurn: options.onOwnerTurn }),
    onStage: options.onStage ?? (() => {}),
  });
}

/**
 * A Telegram rig's intake (k-coord-1): the real `createIntake` over the database's journal, whose turn
 * is the given owner turns' `ownerText`, so a rig's fake conversation still answers the phone.
 */
export function testIntake(database: SqliteDatabase, turns: Pick<OwnerTurns, "ownerText">): Intake {
  return createIntake({
    journal: createJournal(database),
    talk: (input) => turns.ownerText(input.text, {
      channel: telegramChannel("text"),
      ...(input.onSegmentEnd === undefined ? {} : { onSegmentEnd: input.onSegmentEnd }),
    }),
  });
}

export type HarnessOptions = {
  /** `run()`'s persona refresh: the loop calls it at the start of every owner turn (p-a). */
  onOwnerTurn?: () => Promise<void>;
};

export type Harness = {
  loop: VoiceLoop;
  db: OpenedDb;
  clock: FakeClock;
  stt: FakeStt;
  tts: FakeTts;
  llm: FakeConversation;
  stages: StageLine[];
  page: SimulatedPage;
  stop(): Promise<void>;
};

/** Start the real loop with the fakes wired in and one page connected. */
export async function startHarness(options: HarnessOptions = {}): Promise<Harness> {
  const clock = new FakeClock();
  const db = await openDb(":memory:");
  const stt = fakeStt();
  const tts = fakeTts(clock);
  const llm = fakeConversation();
  const stages: StageLine[] = [];
  const onStage = (stage: string, fields?: Record<string, unknown>) =>
    void stages.push(fields === undefined ? { stage } : { stage, fields });
  const loop = startVoiceLoop({
    env: KEYS,
    database: db.database,
    conversation: llm.conversation,
    ownerTurns: testOwnerTurns({
      conversation: llm.conversation,
      clock,
      ...(options.onOwnerTurn === undefined ? {} : { onOwnerTurn: options.onOwnerTurn }),
      onStage,
    }),
    speech: { stt: stt.create, transcribe: async () => ({ empty: "dropped", spokenMs: 0 }), tts: tts.synthesize },
    controller: new MockTaskController(),
    port: 0,
    mockDelayMs: 0,
    clock,
    onStage,
  });
  const page = await openPage(clock, loop);
  return {
    loop,
    db,
    clock,
    stt,
    tts,
    llm,
    stages,
    page,
    async stop() {
      page.close();
      await loop.stop();
      await db.close();
    },
  };
}
