// Gateway LiveKit room sessions (`device` and `page`, k-lkdevice-1 and k-lkpage-1). Joins each
// room as "homeagent", wires room reports via `room-reports.ts` and `board-input.ts` (`roomHooks`,
// which gates `device` audio input on the board's microphone state, k-vadgate-1 and k-vadgate-2),
// exposes a DeliveryPort (`device-port.ts`), wraps room audio output with `MediaOutput` (plus `sound()` on `device`;
// the page room publishes its output only while a page is in it, `page-output.ts`, k-pageout-1),
// binds `ha.interrupt` on `page`, and notifies the wiring when the first client shares a started
// session so pre-restart unanswered sentences are retaken (k-devrecover-1). A session that LiveKit
// closes by itself (after repeated errors) ends the connection, so the room is left and joined
// again with a new session (d-voicedead-1).
//
// Callers: `channels/voice/wire.ts` and tests.

import { initializeLogger, stt, tokenize, tts, voice, type VAD } from "@livekit/agents";
import { Room, RoomEvent, TrackKind, TrackPublishOptions, TrackSource } from "@livekit/rtc-node";
import { AccessToken } from "livekit-server-sdk";
import type { DeliveryPort, StandbyCause } from "../../coordinator/delivery";
import type { Intake } from "../../coordinator/intake";
import { isSilentReply, type Journal } from "../../coordinator/journal";
import { createStageLog, type Stage } from "../../ops/log";
import type { Speech } from "../../voice/speech";
import { roomHooks, type BoardMicrophoneState } from "./board-input";
import { createAudioHandover, HomeLLM, type VoiceRoom } from "./home-llm";
import { createSendWatch } from "./agent-standby";
import { createDevicePort, createDeviceSound, ROOM_AUDIO_SAMPLE_RATE } from "./device-port";
import { createSpeechRate } from "./heard-part";
import { MediaOutput, type DeviceSound } from "./media-output";
import { presenceOutput } from "./page-output";
import { bindReports, errMessage, type RoomBoard } from "./room-reports";
import { loadSileroVad } from "./silero-vad";
import { loadTextEouIfAvailable, type TextTurnDetector } from "./text-eou";
import { HomeSTT, HomeTTS } from "./speech-plugins";

export const AGENT_IDENTITY = "homeagent";
const ROOM_AUDIO_QUEUE_MS = 200;
const BACKOFF_MS = [2000, 4000, 8000, 16000, 30000] as const;
// LiveKit's TTS and audio idle timers per segment (d-voiceflush-1): one round's text, a passed-over first engine and the next engine's first audio fit in it.
const SPEECH_IDLE_MS = 20_000;
export const STOP_TIMEOUT_MS = 1000;

let loggerInitialized = false;
let vadPromise: Promise<VAD> | undefined;

function loadVad(): Promise<VAD> {
  return (vadPromise ??= loadSileroVad().catch((error: unknown) => {
    vadPromise = undefined;
    throw error;
  }));
}

let turnDetectorPromise: Promise<TextTurnDetector | undefined> | undefined;

// The text end-of-turn model is optional: when its files are absent every room keeps VAD-only endpointing.
function loadTurnDetector(onStage: Stage): Promise<TextTurnDetector | undefined> {
  return (turnDetectorPromise ??= loadTextEouIfAvailable({}, onStage));
}

export type DeviceVoiceEnv = Partial<
  Record<"LIVEKIT_URL" | "LIVEKIT_API_KEY" | "LIVEKIT_API_SECRET", string>
>;

export type VoiceRoomDeps = {
  room: VoiceRoom;
  env: DeviceVoiceEnv;
  intake: Pick<Intake, "owner" | "cut" | "report">;
  journal: Pick<Journal, "heard">;
  speech: Pick<Speech, "transcribe" | "tts"> & Partial<Pick<Speech, "stt" | "ttsStream">>;
  onStage: Stage;
  onBoard?(board: RoomBoard | undefined): void;
  onMicrophone?(state: BoardMicrophoneState): void;
  /** Called when a room client reports standby or leaves the room (k-noanswer-1). */
  onStandby?(cause: StandbyCause): void;
  /** Called once per room, at the first moment both hold: a matching client is in the room and this connect's `session.start` has resolved (k-devrecover-1). */
  onFirstBoard?(): void;
};

export type DeviceVoiceDeps = Omit<VoiceRoomDeps, "room">;

export type DeviceVoiceChannel = {
  port(): DeliveryPort | undefined;
  /** Sound playback on the room's published audio track (k-devplay-1), or `undefined` until a started session shares the room with a board. */
  sound(): DeviceSound | undefined;
  /** Answers one recovered sentence there: its turn through intake, then the reply spoken on the port (k-devrecover-1). */
  retake(seq: number, text: string, tag: string | undefined): Promise<void>;
  stop(): Promise<void>;
};

export async function withTimeout(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([work.catch(() => {}), new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); })]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Mint a fresh LiveKit JWT for the gateway's `homeagent` participant in `room`. */
export function createRoomToken(room: VoiceRoom, apiKey: string, apiSecret: string): Promise<string> {
  const grant = new AccessToken(apiKey, apiSecret, { identity: AGENT_IDENTITY, ttl: "24h" });
  grant.addGrant({ roomJoin: true, room, canPublish: true, canSubscribe: true, canPublishData: true });
  return grant.toJwt();
}

/** Mint a fresh LiveKit JWT for the gateway's `homeagent` participant in room `device`. */
export function createDeviceToken(apiKey: string, apiSecret: string): Promise<string> {
  return createRoomToken("device", apiKey, apiSecret);
}

/** Fires `fire` once in its life: the first time `note` reports both a started session and a
 * client in the room, whichever reached `note` second (k-devrecover-1). A process makes one per room. */
export function createFirstBoard(fire: () => void): { note(started: boolean, hasBoard: boolean): void } {
  let fired = false;
  return {
    note(started, hasBoard) {
      if (!started || !hasBoard || fired) return;
      fired = true;
      fire();
    },
  };
}

/** Interrupt the room's active speech without throwing when the session is not running. */
export function safeInterrupt(
  session: Pick<voice.AgentSession, "interrupt">,
  room: VoiceRoom,
  onStage: Stage,
): void {
  try {
    const pending = session.interrupt();
    void Promise.resolve(pending?.await).catch((error: unknown) => {
      const message = errMessage(error);
      onStage(message.includes("not running") ? "interrupt_ignored" : "interrupt_failed", { room, message });
    });
  } catch (error) {
    onStage("interrupt_ignored", { room, message: errMessage(error) });
  }
}

/** Resolves when a connection ends: the room disconnects, `signal` aborts, or LiveKit closes the
 * session by itself (d-voicedead-1). Only a `Close` that ends the wait calls `onClosed`; a later one
 * (the gateway's own `session.close()`) calls nothing. */
export function connectionEnd(
  room: Pick<Room, "once" | "off">,
  session: Pick<voice.AgentSession, "once">,
  signal: AbortSignal,
  onClosed: (fields: Record<string, unknown>) => void,
): Promise<void> {
  return new Promise<void>((resolve) => {
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      room.off(RoomEvent.Disconnected, end);
      signal.removeEventListener("abort", end);
      resolve();
    };
    room.once(RoomEvent.Disconnected, end);
    signal.addEventListener("abort", end, { once: true });
    session.once(voice.AgentSessionEventTypes.Close, (ev) => {
      if (ended) return;
      const error = ev.error as { type?: unknown } | null;
      onClosed({ reason: ev.reason, ...(typeof error?.type === "string" ? { error: error.type } : {}) });
      end();
    });
  });
}

/** Retake a recovered sentence for `conv` (k-devrecover-1, k-lkpage-1): the turn goes through intake
 * with the row's seq and tag and no `onSeq`, then the whole reply is sent on the port — unless cut,
 * empty, explicitly silent, missing a port, or failed. */
export async function retakeOnPort(
  deps: { conv?: VoiceRoom; intake: Pick<Intake, "owner">; port(): DeliveryPort | undefined; onStage: Stage },
  seq: number,
  text: string,
  tag: string | undefined,
): Promise<void> {
  const conv = deps.conv ?? "device";
  let cut = false;
  let reply = "";
  // A failed attempt's text is not the agent's words: only the retry's reply is sent (k-agentloop-1).
  const stream = deps.intake.owner(conv, text, { seq, onCut: () => { cut = true; }, onAttemptFailed: () => { reply = ""; }, ...(tag === undefined ? {} : { tag }) });
  for await (const delta of stream) reply += delta;
  if (cut) {
    deps.onStage(`${conv}_retake_cut`, { seq });
    return;
  }
  if (isSilentReply(reply)) return;
  const target = deps.port();
  if (target === undefined) { deps.onStage(`${conv}_retake_unsent`, { seq }); return; }
  const sent = await target.send(reply);
  if (!sent.ok) deps.onStage(`${conv}_retake_failed`, { seq, reason: sent.reason });
}

/** Start the background LiveKit session for one room (`device` or `page`), returning `undefined` if unconfigured. */
export function startVoiceRoom(deps: VoiceRoomDeps): DeviceVoiceChannel | undefined {
  const roomName = deps.room;
  const url = deps.env.LIVEKIT_URL?.trim() ?? "";
  const apiKey = deps.env.LIVEKIT_API_KEY?.trim() ?? "";
  const apiSecret = deps.env.LIVEKIT_API_SECRET?.trim() ?? "";
  if (url === "" || apiKey === "" || apiSecret === "") {
    deps.onStage("voice_room_off", { room: roomName });
    return undefined;
  }

  if (!loggerInitialized) {
    initializeLogger({ pretty: false, level: "warn" });
    loggerInitialized = true;
  }

  let stopped = false;
  const stopController = new AbortController();
  let activeSession: voice.AgentSession | undefined;
  let activeRoom: Room | undefined;
  let activeBoards: ReturnType<typeof bindReports> | undefined;
  let activeOutput: MediaOutput | undefined;
  // d-heardpart-1: this room's syllables per played second, measured on the segments that played whole; it outlives a reconnect.
  const speechRate = createSpeechRate();
  let activeStarted = false;
  const firstBoard = createFirstBoard(() => deps.onFirstBoard?.());
  // k-boardstandby-1: one watch of device sends per room, shared by every port, so a held `agent` standby waits for the last send.
  const sends = createSendWatch();

  const port = (): DeliveryPort | undefined =>
    createDevicePort({
      room: roomName, hasBoard: () => activeBoards?.hasBoard() ?? false, session: () => activeSession,
      heard: { last: () => activeOutput?.lastSpeech(), rate: speechRate }, sends,
    });
  const sound = (): DeviceSound | undefined =>
    roomName === "device"
      ? createDeviceSound({ hasBoard: () => activeBoards?.hasBoard() ?? false, started: () => activeStarted, output: () => activeOutput })
      : undefined;

  const connectOnce = async (attempt: number, onConnected: () => void): Promise<void> => {
    deps.onStage("voice_room_connecting", { room: roomName, attempt });
    const [vad, turnDetection] = await Promise.all([loadVad(), loadTurnDetector(deps.onStage)]);
    if (stopped) return;

    const token = await createRoomToken(roomName, apiKey, apiSecret);
    if (stopped) return;

    const room = new Room();
    activeRoom = room;
    // False until this connect's `session.start` resolves: a client joining before that waits for it.
    let started = false;

    const handover = createAudioHandover();
    const session = new voice.AgentSession({
      vad,
      stt: deps.speech.stt !== undefined
        ? new HomeSTT({ speech: deps.speech, vad, onStage: deps.onStage, onUtteranceAudio: handover.save })
        : new stt.StreamAdapter(new HomeSTT({ speech: deps.speech, onUtteranceAudio: handover.save }), vad),
      llm: new HomeLLM({ conv: roomName, intake: deps.intake, takeUtteranceAudio: handover.take, onStage: deps.onStage }),
      tts: deps.speech.ttsStream !== undefined
        ? new HomeTTS({ speech: deps.speech })
        : new tts.StreamAdapter(
            new HomeTTS({ speech: deps.speech }),
            new tokenize.basic.SentenceTokenizer({ retainFormat: true }),
          ),
      ttsTextTransforms: null,
      ttsReadIdleTimeout: SPEECH_IDLE_MS,
      forwardAudioIdleTimeout: SPEECH_IDLE_MS,
      ...(turnDetection ? { turnHandling: { turnDetection } } : {}),
    });
    session.on(voice.AgentSessionEventTypes.Error, (ev) => {
      deps.onStage("voice_session_error", { message: errMessage(ev.error) });
    });

    const trackPublishOptions = new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE, dtx: false });
    const roomAudio = new voice.ParticipantAudioOutput(room, {
      sampleRate: ROOM_AUDIO_SAMPLE_RATE,
      numChannels: 1,
      trackPublishOptions,
      queueSizeMs: ROOM_AUDIO_QUEUE_MS,
    });
    const mediaOutput = new MediaOutput(
      roomAudio,
      createStageLog("channels/voice/media-output.ts"),
      () => activeBoards?.cutSpeech(),
      { onPause: () => activeBoards?.pauseSpeech(), onSpeechFinished: () => activeBoards?.speechFinished() },
    );
    session.output.audio = mediaOutput;
    const outputAbort = new AbortController();
    const onOutputStop = () => outputAbort.abort();
    stopController.signal.addEventListener("abort", onOutputStop, { once: true });
    const pageOutput =
      roomName === "page"
        ? presenceOutput(
            {
              async publish() {
                let onPublished!: () => void;
                const published = new Promise<void>((resolve) => {
                  onPublished = () => resolve();
                  room.once(RoomEvent.LocalTrackPublished, onPublished);
                });
                const started = roomAudio.start(outputAbort.signal);
                started.catch(() => {});
                try {
                  await Promise.race([published, started]);
                } finally {
                  room.off(RoomEvent.LocalTrackPublished, onPublished);
                }
              },
              async unpublish() {
                const local = room.localParticipant;
                if (!local) return;
                for (const [sid, pub] of local.trackPublications) {
                  if (pub.kind === TrackKind.KIND_AUDIO) await local.unpublishTrack(sid);
                }
              },
            },
            (stage, fields) => deps.onStage(stage, { room: roomName, ...fields }),
          )
        : undefined;

    const disconnected = connectionEnd(room, session, stopController.signal, (fields) =>
      deps.onStage("voice_session_closed", { room: roomName, ...fields }),
    );

    try {
      await room.connect(url, token, { autoSubscribe: true, dynacast: false });
      if (stopped) return;
      if (roomName === "device") {
        void roomAudio.start(outputAbort.signal).catch((error) => {
          if (!outputAbort.signal.aborted) deps.onStage("voice_output_start_failed", { message: errMessage(error) });
        });
      }

      activeBoards = bindReports(session, room, {
        room: roomName,
        intake: deps.intake,
        journal: deps.journal,
        heard: { last: () => mediaOutput.lastSpeech(), rate: speechRate },
        sends,
        onStage: deps.onStage,
        ...roomHooks(roomName, {
          ...deps,
          input: session.input,
          duck: (on) => mediaOutput.duck(on),
        }),
        onClients: (present) => {
          if (!present) mediaOutput.stop();
          else firstBoard.note(started, true);
          pageOutput?.clients(present);
        },
        onInterrupt: () => safeInterrupt(session, roomName, deps.onStage),
      });
      activeSession = session;
      activeOutput = mediaOutput;

      await session.start({
        agent: new voice.Agent({ instructions: "" }),
        room,
        inputOptions: { audioEnabled: true, audioSampleRate: 16000, audioNumChannels: 1, closeOnDisconnect: false },
        outputOptions: { audioEnabled: true, audioPublishOptions: trackPublishOptions },
      });
      started = true;
      activeStarted = true;
      // A client already in the room at bind did not fire above (`started` was false); it fires now
      // that the session's start has resolved and the port can speak (k-devrecover-1).
      firstBoard.note(started, activeBoards.hasBoard());
      onConnected();
      deps.onStage("voice_room_connected", { room: roomName, identity: AGENT_IDENTITY });
      await disconnected;
    } finally {
      const hadBoard = activeBoards?.hasBoard() ?? false;
      activeBoards?.close();
      activeStarted = false;
      if (activeOutput === mediaOutput) activeOutput = undefined;
      mediaOutput.stop();
      activeSession = undefined;
      activeBoards = undefined;
      if (activeRoom === room) activeRoom = undefined;
      if (hadBoard && roomName === "device") deps.onBoard?.(undefined);
      stopController.signal.removeEventListener("abort", onOutputStop);
      outputAbort.abort();
      await withTimeout(session.close(), STOP_TIMEOUT_MS);
      await withTimeout(roomAudio.close(), STOP_TIMEOUT_MS);
      await withTimeout(room.disconnect(), STOP_TIMEOUT_MS);
    }
  };

  void (async () => {
    let attempt = 0;
    let failures = 0;
    while (!stopped) {
      attempt += 1;
      try {
        await connectOnce(attempt, () => { failures = 0; });
      } catch (error) {
        deps.onStage("voice_room_connect_failed", { room: roomName, attempt, message: errMessage(error) });
      }
      if (stopped) break;
      failures += 1;
      const delayMs = BACKOFF_MS[Math.min(failures - 1, BACKOFF_MS.length - 1)]!;
      await abortableDelay(delayMs, stopController.signal);
    }
  })();

  return {
    port,
    sound,
    retake: (seq, text, tag) => retakeOnPort({ conv: roomName, intake: deps.intake, port, onStage: deps.onStage }, seq, text, tag),
    async stop() {
      if (stopped) return;
      stopped = true;
      stopController.abort();
      const session = activeSession;
      const room = activeRoom;
      const output = activeOutput;
      const hadBoard = activeBoards?.hasBoard() ?? false;
      activeBoards?.close();
      activeStarted = false;
      activeOutput = undefined;
      activeSession = undefined;
      activeRoom = undefined;
      activeBoards = undefined;
      output?.stop();
      if (hadBoard && roomName === "device") deps.onBoard?.(undefined);
      if (session) await withTimeout(session.close(), STOP_TIMEOUT_MS);
      if (room) await withTimeout(room.disconnect(), STOP_TIMEOUT_MS);
    },
  };
}

/** Start the background LiveKit session for room `device`. */
export function startDeviceVoice(deps: DeviceVoiceDeps): DeviceVoiceChannel | undefined {
  return startVoiceRoom({ ...deps, room: "device" });
}
