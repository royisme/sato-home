// Default production LiveKit room adapter for the board link relay (split from board-link.ts per Z1/Z2, k-record-1).
// Callers: `channels/device/board-link.ts`, tests.

import {
  AudioSource,
  AudioStream,
  LocalAudioTrack,
  Room,
  RoomEvent,
  TrackKind,
  TrackPublishOptions,
  TrackSource,
  type RemoteTrack,
} from "@livekit/rtc-node";
import type { BoardLinkAudioTrack, BoardLinkRoom } from "./board-link";

/** Board audio format: 16 kHz mono PCM16. */
const BOARD_SAMPLE_RATE = 16000;
const BOARD_CHANNELS = 1;

/** Default production room adapter backed by `@livekit/rtc-node`. */
export function createRtcBoardLinkRoom(): BoardLinkRoom {
  const room = new Room();
  const trackWrappers = new WeakMap<RemoteTrack, BoardLinkAudioTrack>();
  const wrapTrack = (track: RemoteTrack): BoardLinkAudioTrack => {
    const existing = trackWrappers.get(track);
    if (existing !== undefined) return existing;
    const wrapped: BoardLinkAudioTrack = { openStream: (options) => new AudioStream(track, options) };
    trackWrappers.set(track, wrapped);
    return wrapped;
  };
  const requireLocal = () => {
    const local = room.localParticipant;
    if (local === undefined) throw new Error("local participant not connected");
    return local;
  };
  return {
    connect: (url, token, options) => room.connect(url, token, { autoSubscribe: options.autoSubscribe, dynacast: false }),
    disconnect: () => room.disconnect(),
    async publishMicrophone() {
      const local = requireLocal();
      const source = new AudioSource(BOARD_SAMPLE_RATE, BOARD_CHANNELS);
      const track = LocalAudioTrack.createAudioTrack("microphone", source);
      await local.publishTrack(track, new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE }));
      return source;
    },
    publishData: (data, options) => requireLocal().publishData(data, options),
    registerRpcMethod: (method, handler) => requireLocal().registerRpcMethod(method, handler),
    onTrackSubscribed(listener) {
      room.on(RoomEvent.TrackSubscribed, (track, _pub, participant) => {
        if (track.kind === TrackKind.KIND_AUDIO) listener(wrapTrack(track), participant);
      });
    },
    onTrackUnsubscribed(listener) {
      room.on(RoomEvent.TrackUnsubscribed, (track, _pub, participant) => {
        if (track.kind === TrackKind.KIND_AUDIO) listener(wrapTrack(track), participant);
      });
    },
    onDataReceived(listener) {
      room.on(RoomEvent.DataReceived, (payload, participant, _kind, topic) => listener(payload, participant, topic));
    },
    onParticipantDisconnected: (listener) => void room.on(RoomEvent.ParticipantDisconnected, listener),
    onDisconnected: (listener) => void room.on(RoomEvent.Disconnected, listener),
  };
}
