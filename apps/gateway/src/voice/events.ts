// The voice events of the caption panel (ui-protocol v1): the STT and reply moments one Turn can
// see. Callers: `voice/turn.ts`, which emits them, and the wiring (`voice-loop.ts`) that sends each
// one on the page's socket; a later device reads the same shape (d-dep-2). No channel module is
// imported here, so the page and the device depend on `voice/`, never the reverse. Types only: no
// value, no clock, no seam a test replaces.

/** The voice events of the caption panel; the Turn emits the ones it can see (voice/turn.ts). */
export type VoiceEventName =
  | "STT_PARTIAL"
  | "STT_FINAL"
  | "RESPONSE_STARTED"
  | "STREAM_COMPLETED"
  | "STT_FAILED"
  | "RESPONSE_FAILED";

export type VoiceEvent = {
  type: "voice";
  turnId: number;
  event: VoiceEventName;
  text?: string;
  message?: string;
};
