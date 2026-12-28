// LiveKit LLM adapter for the voice LiveKit rooms `device` and `page` (k-lkdevice-1, k-lkpage-1).
// Bridges LiveKit's LLM interface to coordinator intake for the room's conversation, reading only the last owner message.
// A stream LiveKit closes (the owner's barge-in) calls `intake.cut`, which stops the speech and, before a tool call has begun, the turn (k-voicejoin-1).
// A round's end becomes LiveKit's flush mark, so the round's text is spoken while the next round's tools run (d-voiceflush-1).
// Every chunk of a reply carries its owner row's seq in `delta.extra` (`REPLY_TO_EXTRA`), so the voice room's report names its own reply (d-issues-2, #135).
// Callers: `channels/voice/session.ts` and `home-llm.test.ts`.

import { DEFAULT_API_CONNECT_OPTIONS, FlushSentinel, llm, type APIConnectOptions } from "@livekit/agents";
import { randomUUID } from "node:crypto";
import { isSilentReply, SILENT_MARKER } from "../../coordinator/journal";
import type { Intake } from "../../coordinator/intake";
import type { Stage } from "../../ops/log";

export type VoiceRoom = "device" | "page";

/**
 * Fixed host context tag prepended to transcribed board speech passed into intake (k-heardfacts-1). It says how the
 * words reached the host and never who spoke or to whom, because a microphone proves neither.
 */
export const DEVICE_TAG =
  "[device] Speech-to-text wrote this from what the room audio board's microphone heard; it does not tell who spoke or to whom. Your reply is spoken aloud by the board. A reply that is empty or starts with [SILENT] sends nothing.";

/**
 * Fixed host context tag prepended to transcribed web page speech passed into intake (k-heardfacts-1). It says how the
 * words reached the host and never who spoke or to whom, because a microphone proves neither.
 */
export const PAGE_TAG =
  "[page] Speech-to-text wrote this from what the microphone of the voice web page on the Mac heard; it does not tell who spoke or to whom. Your reply is spoken aloud on the page. A reply that is empty or starts with [SILENT] sends nothing.";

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
    try {
      if (signal.aborted) return;
      const items = this.chatCtx.items;
      const last = items[items.length - 1];
      const text = last?.type === "message" && last.role === "user" ? last.textContent : undefined;
      if (text === undefined || text.trim().length === 0) {
        this.#deps.onStage?.("no_owner_words");
        return;
      }

      const id = randomUUID();
      let state: SilentFilterState = { kind: "pending", buffer: "" };
      let replyTo: number | undefined;
      const emit = (content: string): boolean => {
        if (content === "") return false;
        this.queue.put({ id, delta: { role: "assistant", content, ...(replyTo === undefined ? {} : { extra: { [REPLY_TO_EXTRA]: replyTo } }) } });
        return true;
      };

      const audio = this.#deps.takeUtteranceAudio?.(text);
      const stream = this.#deps.intake.owner(this.#conv, text, {
        tag: ROOM_TAGS[this.#conv],
        ...(audio === undefined ? {} : { audio }),
        onSeq: (seq) => { replyTo = seq; },
        onSegmentEnd: () => {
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
    } finally {
      signal.removeEventListener("abort", this.#onAbort);
    }
  }
}
