// LiveKit LLM adapter for the voice LiveKit rooms `device` and `page` (k-lkdevice-1, k-lkpage-1).
// Bridges LiveKit's LLM interface to coordinator intake for the room's conversation, reading only the last owner message.
// A stream LiveKit closes (the owner's barge-in) calls `intake.cut`, which stops the speech and, before a tool call has begun, the turn (k-voicejoin-1).
// A round's end becomes LiveKit's flush mark, so the round's text is spoken while the next round's tools run (d-voiceflush-1).
// Every chunk of a reply carries its owner row's seq in `delta.extra` (`REPLY_TO_EXTRA`), so the voice room's report names its own reply (d-issues-2, #135).
// Callers: `channels/voice/session.ts` and `home-llm.test.ts`.

import { DEFAULT_API_CONNECT_OPTIONS, FlushSentinel, llm, type APIConnectOptions } from "@livekit/agents";
import { randomUUID } from "node:crypto";
import { isSilentReply, SILENT_MARKER, SILENT_SENDS_NOTHING } from "../../coordinator/journal";
import type { Intake } from "../../coordinator/intake";
import type { Stage } from "../../ops/log";

export type VoiceRoom = "device" | "page";

/**
 * Fixed host context tag prepended to transcribed board speech passed into intake (k-heardfacts-1). It says how the
 * words reached the host and never who spoke or to whom, because a microphone proves neither.
 */
export const DEVICE_TAG =
  `[device] Speech-to-text wrote this from what the room audio board's microphone heard; it does not tell who spoke or to whom. Your reply is spoken aloud by the board. ${SILENT_SENDS_NOTHING}`;

/**
 * Fixed host context tag prepended to transcribed web page speech passed into intake (k-heardfacts-1). It says how the
 * words reached the host and never who spoke or to whom, because a microphone proves neither.
 */
export const PAGE_TAG =
  `[page] Speech-to-text wrote this from what the microphone of the voice web page on the Mac heard; it does not tell who spoke or to whom. Your reply is spoken aloud on the page. ${SILENT_SENDS_NOTHING}`;

const ROOM_TAGS: Record<VoiceRoom, string> = {
  device: DEVICE_TAG,
  page: PAGE_TAG,
};

/**
 * The `extra` key on every chunk of a reply: the seq of the owner row it answers. LiveKit merges a chunk's
 * `delta.extra` into the reply (generation.js:547-548) and puts it on the interrupted message
 * (agent_activity.js:3086), so the voice room's report names its own reply (d-issues-2, #135).
 */
export const REPLY_TO_EXTRA = "homeagent_reply_to";

export type AudioHandover = {
  save(text: string, pcm: Int16Array): void;
  take(text: string): Int16Array | undefined;
};

/** Maximum final segments buffered since the last take; prevents unbounded growth if no LLM turn runs. */
const MAX_HANDOVER_PARTS = 16;

/**
 * Utterance audio handover from HomeSTT to HomeLLM (k-geminidecision-1). LiveKit joins every
 * final transcript of one user turn with spaces (`audio_recognition.js:910-911`), so each final's
 * PCM is kept until `take` matches a suffix of the buffered finals and concatenates their samples,
 * then always clears the buffer so stale audio never attaches to later utterances.
 */
export function createAudioHandover(): AudioHandover {
  let parts: { text: string; pcm: Int16Array }[] = [];
  return {
    save(text, pcm) {
      const trimmed = text.trim();
      if (trimmed === "" || pcm.length === 0) return;
      parts.push({ text: trimmed, pcm: new Int16Array(pcm) });
      if (parts.length > MAX_HANDOVER_PARTS) parts.shift();
    },
    take(text) {
      const current = parts;
      parts = [];
      const target = text.trim();
      if (current.length === 0 || target === "") return undefined;
      for (let start = 0; start < current.length; start += 1) {
        const joined = current.slice(start).map((part) => part.text).join(" ");
        if (joined !== target) continue;
        if (start === current.length - 1) return current[start]!.pcm;
        const slice = current.slice(start);
        const total = slice.reduce((sum, part) => sum + part.pcm.length, 0);
        const merged = new Int16Array(total);
        let offset = 0;
        for (const part of slice) {
          merged.set(part.pcm, offset);
          offset += part.pcm.length;
        }
        return merged;
      }
      return undefined;
    },
  };
}

type SilentFilterState =
  | { kind: "pending"; buffer: string }
  | { kind: "speaking"; emitted: boolean }
  | { kind: "suppressed" };

export type HomeLLMDeps = {
  conv?: VoiceRoom;
  intake: Pick<Intake, "owner" | "cut">;
  takeUtteranceAudio?: (text: string) => Int16Array | undefined;
  onStage?: Stage;
  /** The clock the reply's times use, counted from the owner's last word (k-voiceturn-1); a test replaces it. */
  now?: () => number;
};

/** LiveKit `llm.LLM` implementation that routes each final transcript to `intake.owner(conv, ...)`. */
export class HomeLLM extends llm.LLM {
  readonly #deps: HomeLLMDeps;

  constructor(deps: HomeLLMDeps) {
    super();
    this.#deps = deps;
  }

  label(): string {
    return "homeagent";
  }

  override get model(): string {
    return "homeagent";
  }

  override get provider(): string {
    return "homeagent";
  }

  chat({
    chatCtx,
    toolCtx,
    connOptions = DEFAULT_API_CONNECT_OPTIONS,
  }: {
    chatCtx: llm.ChatContext;
    toolCtx?: llm.ToolContext;
    connOptions?: APIConnectOptions;
    parallelToolCalls?: boolean;
    toolChoice?: llm.ToolChoice;
    extraKwargs?: Record<string, unknown>;
  }): llm.LLMStream {
    return new HomeLLMStream(this, { chatCtx, toolCtx, connOptions }, this.#deps);
  }
}

/** Single-turn stream backed by `intake.owner(conv, ...)` without LiveKit context history or APIError retries. */
export class HomeLLMStream extends llm.LLMStream {
  readonly #deps: HomeLLMDeps;
  readonly #conv: VoiceRoom;
  #aborted = false;

  readonly #onAbort = () => {
    if (this.#aborted) return;
    this.#aborted = true;
    this.#deps.intake.cut(this.#conv);
  };

  constructor(
    llmInstance: HomeLLM,
    options: {
      chatCtx: llm.ChatContext;
      toolCtx?: llm.ToolContext;
      connOptions: APIConnectOptions;
    },
    deps: HomeLLMDeps,
  ) {
    super(llmInstance, options);
    this.#deps = deps;
    this.#conv = deps.conv ?? "device";
    if (this.abortController.signal.aborted) {
      this.#onAbort();
    } else {
      this.abortController.signal.addEventListener("abort", this.#onAbort, { once: true });
    }
  }

  protected async run(): Promise<void> {
    const signal = this.abortController.signal;
    const now = this.#deps.now ?? Date.now;
    const items = this.chatCtx.items;
    const last = items[items.length - 1];
    // LiveKit fills the owner message's metrics at the commit, after an early reply may have started (k-voiceturn-1).
    const ownerMessage = last?.type === "message" && last.role === "user" ? last : undefined;
    let state: SilentFilterState = { kind: "pending", buffer: "" };
    let replyTo: number | undefined;
    let textAt: number | undefined;
    let toolAt: number | undefined;
    let failed = false;
    try {
      if (signal.aborted) return;
      const text = ownerMessage?.textContent;
      if (text === undefined || text.trim().length === 0) {
        this.#deps.onStage?.("no_owner_words");
        return;
      }

      const id = randomUUID();
      const emit = (content: string): boolean => {
        if (content === "") return false;
        this.queue.put({ id, delta: { role: "assistant", content, ...(replyTo === undefined ? {} : { extra: { [REPLY_TO_EXTRA]: replyTo } }) } });
        if (textAt === undefined) textAt = now();
        return true;
      };

      const audio = this.#deps.takeUtteranceAudio?.(text);
      const stream = this.#deps.intake.owner(this.#conv, text, {
        tag: ROOM_TAGS[this.#conv],
        ...(audio === undefined ? {} : { audio }),
        onSeq: (seq) => { replyTo = seq; },
        // The next attempt is a reply of its own, so its [SILENT] is read as one also after words were spoken (k-mouthroute-1).
        onAttemptFailed: () => { state = { kind: "pending", buffer: "" }; },
        onSegmentEnd: () => {
          // A round ended in tool calls before any speakable text: the first one starts the owner's silence (k-voiceturn-1).
          if (!signal.aborted && textAt === undefined && toolAt === undefined) toolAt = now();
          // An LLM node may return a FlushSentinel (agent.d.ts:149), the default node passes each item on unchanged (agent.js:366-368), and the metrics loop reads only optional fields (llm/llm.js:248-270).
          // boundary: the sentinel rides the framework's chunk queue; the consumer checks it by identity
          if (!signal.aborted && state.kind === "speaking" && state.emitted) this.queue.put(FlushSentinel as unknown as llm.ChatChunk);
        },
      });
      for await (const delta of stream) {
        if (signal.aborted) break;
        if (state.kind === "suppressed") continue;
        if (state.kind === "speaking") {
          if (emit(delta)) state = { kind: "speaking", emitted: true };
          continue;
        }
        const buffer: string = state.buffer + delta;
        const trimmed = buffer.trimStart();
        if (trimmed.startsWith(SILENT_MARKER)) {
          state = { kind: "suppressed" };
          continue;
        }
        if (trimmed === "" || SILENT_MARKER.startsWith(trimmed)) {
          state = { kind: "pending", buffer };
          continue;
        }
        state = { kind: "speaking", emitted: emit(buffer) };
      }
      if (!signal.aborted && state.kind === "pending" && !isSilentReply(state.buffer)) {
        emit(state.buffer);
      }
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      signal.removeEventListener("abort", this.#onAbort);
      if (replyTo !== undefined) {
        const end = signal.aborted ? "cut" : failed ? "failed" : textAt !== undefined ? "text" : state.kind === "suppressed" ? "silent" : "none";
        const endedAt = now();
        const metrics = ownerMessage?.metrics;
        const fields: Record<string, unknown> = { room: this.#conv, seq: replyTo, end };
        const zeroMs = metrics?.stoppedSpeakingAt === undefined ? undefined : Math.round(metrics.stoppedSpeakingAt * 1000);
        if (metrics !== undefined && zeroMs !== undefined) {
          if (typeof metrics.transcriptionDelay === "number") fields.stt_ms = Math.round(metrics.transcriptionDelay * 1000);
          if (typeof metrics.endOfTurnDelay === "number") fields.turn_ms = Math.round(metrics.endOfTurnDelay * 1000);
          if (toolAt !== undefined && (textAt !== undefined || end === "cut")) fields.tool_ms = Math.round(toolAt - zeroMs);
          if (textAt !== undefined) fields.text_ms = Math.round(textAt - zeroMs);
          fields.end_ms = Math.round(endedAt - zeroMs);
        }
        // k-voiceturn-1: one voice_reply per reply, with its owner row's seq; times are milliseconds from
        // metrics.stoppedSpeakingAt (the owner's last word), except tts_ms in room-reports.ts's voice_sound.
        // A voice_reply with no voice_sound of the same seq is a turn the owner heard nothing of; the first
        // piece went to speech at sound_ms - tts_ms; the model rounds and their tools are the controller_round
        // lines of the seq; stages overlap (a reply may start before the turn is finished) and are never summed.
        this.#deps.onStage?.("voice_reply", fields);
      }
    }
  }
}
