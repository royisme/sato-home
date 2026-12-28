// Outgoing speech: generations, the played-to-heard timeline and the stop button.
// Caller: voice/turn.ts. A frame is `[u32 generation][u32 utteranceId][u32 seq][pcm16]`, big-endian;
// the page drops frames of an older generation, so a late frame never brings a stopped reply back.
// A `playback_ack` says how many ms the page really played; the timeline turns that into the
// characters the owner heard, which the next `submit` carries as `heard` (docs/phase-1.md section 2).

import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";

/** PCM16 mono 16 kHz is 32000 bytes per second, so 32 bytes per millisecond. */
const BYTES_PER_MS = 32;

/** Frame header: generation, utterance id, sequence, each a big-endian u32. */
const HEADER_BYTES = 12;

/**
 * One TTS sentence inside a reply. `start` and `chars` are offsets into the reply text, which grows
 * one sentence at a time; `ms` is the audio sent for the sentence and `complete` says all of it was
 * sent — either TTS moved on or the reply's stream ended — so that `ms` is its whole duration.
 */
type Sentence = {
  start: number;
  chars: number;
  ms: number;
  complete: boolean;
};

type Utterance = {
  id: number;
  generation: number;
  replyText: string;
  sentences: Sentence[];
  heardChars: number;
  seq: number;
};

export type PlaybackAck = {
  generation: number;
  utteranceId: number;
  playedMs: number;
};

export type PlaybackOptions = {
  /** The WebSocket sink: binary audio frames and JSON control messages. */
  send(message: Uint8Array | string): void;
  /** The shared SQLite adapter; the row lives in `ha_utterances`. */
  database: SqliteDatabase;
};

export class Playback {
  /** Bumped by stop(); every frame carries it and the page drops older ones. */
  private generation = 0;
  private utterance?: Utterance;
  /** The heard part of the latest interrupted reply, for the next `submit`. */
  heard?: string;

  constructor(private readonly options: PlaybackOptions) {}

  get currentGeneration(): number {
    return this.generation;
  }

  /** Start one spoken reply: a fresh utterance id, empty text and timeline, and its row. */
  async begin(): Promise<number> {
    // ha_utterances.id is the primary key of a file that outlives this process, so a counter starting
    // at 1 would collide with the rows of an earlier run; the table says which id is free.
    const highest = await this.options.database.get<{ id: number }>("SELECT coalesce(max(id), 0) AS id FROM ha_utterances");
    const id = highest!.id + 1;
    this.utterance = { id, generation: this.generation, replyText: "", sentences: [], heardChars: 0, seq: 0 };
    this.heard = undefined;
    await this.options.database.run(
      "INSERT INTO ha_utterances (id, generation, reply_text, heard_chars) VALUES (?, ?, '', 0)",
      id,
      this.generation,
    );
    return id;
  }

  /**
   * The notifications this utterance speaks, sent to the page before its audio: once that audio has
   * played out the page acks them, which is what closes the scheduler's ack window.
   */
  announcement(notificationIds: string[]): void {
    const utterance = this.utterance;
    if (utterance === undefined) return;
    this.options.send(JSON.stringify({ type: "announcement", utteranceId: utterance.id, ids: notificationIds }));
  }

  /** Append the next TTS sentence of this reply; its audio follows through `audio`. */
  async sentence(text: string): Promise<void> {
    const utterance = this.utterance!;
    // TTS is past the previous sentence, so its audio is whole and a share of it may be credited.
    this.finish();
    // The space stands in for the separator of the split reply, so the heard text reads as a sentence run.
    if (utterance.replyText) utterance.replyText += " ";
    utterance.sentences.push({ start: utterance.replyText.length, chars: text.length, ms: 0, complete: false });
    utterance.replyText += text;
    await this.options.database.run(
      "UPDATE ha_utterances SET reply_text = ? WHERE id = ?",
      utterance.replyText,
      utterance.id,
    );
  }

  /**
   * The TTS stream of this reply ended: the last sentence's audio is all sent, so an ack at or past the
   * end of the audio credits it whole. Without finish() a barge-in during the last sentence loses it.
   */
  finish(): void {
    const sentence = this.utterance?.sentences.at(-1);
    if (sentence) sentence.complete = true;
  }

  /** One PCM16 chunk of the current sentence, framed for the page. */
  audio(pcm: Uint8Array): void {
    const utterance = this.utterance;
    // stop() made the rest of this reply stale: keep the frame off the wire.
    if (!utterance || utterance.generation !== this.generation) return;
    const sentence = utterance.sentences[utterance.sentences.length - 1];
    const frame = new Uint8Array(HEADER_BYTES + pcm.byteLength);
    const view = new DataView(frame.buffer);
    view.setUint32(0, this.generation);
    view.setUint32(4, utterance.id);
    view.setUint32(8, utterance.seq++);
    frame.set(pcm, HEADER_BYTES);
    sentence.ms += pcm.byteLength / BYTES_PER_MS;
    this.options.send(frame);
  }

  /** The page played `playedMs` of this utterance; record the characters the owner heard. */
  async ack(ack: PlaybackAck): Promise<void> {
    const utterance = this.utterance;
    if (!utterance || utterance.id !== ack.utteranceId) return;
    const heardChars = this.heardCharsAt(utterance, ack.playedMs);
    if (heardChars === utterance.heardChars) return;
    utterance.heardChars = heardChars;
    await this.options.database.run("UPDATE ha_utterances SET heard_chars = ? WHERE id = ?", heardChars, utterance.id);
  }

  /** Stop playback: a new generation, so late frames are dropped, and the heard text so far. */
  async stop(): Promise<string> {
    this.generation++;
    this.options.send(JSON.stringify({ type: "stop_playback", generation: this.generation }));
    const utterance = this.utterance;
    const heard = utterance ? utterance.replyText.slice(0, utterance.heardChars) : "";
    this.heard = heard;
    return heard;
  }

  /**
   * The characters the owner heard: whole sentences that were played through, plus a linear share of
   * the sentence being played — never text whose audio was never sent. A sentence with no audio yet
   * contributes nothing, and so does a sentence still arriving: its `ms` is not its whole duration,
   * so any share of it would credit characters the page has not been given.
   */
  private heardCharsAt(utterance: Utterance, playedMs: number): number {
    let startMs = 0;
    let heard = 0;
    for (const sentence of utterance.sentences) {
      // Nothing of this sentence has reached the page, so nothing after it has either.
      if (sentence.ms === 0) break;
      if (playedMs < startMs + sentence.ms) {
        if (sentence.complete) {
          heard = Math.round(sentence.start + sentence.chars * ((playedMs - startMs) / sentence.ms));
        }
        break;
      }
      if (sentence.complete) heard = sentence.start + sentence.chars;
      startMs += sentence.ms;
    }
    return heard;
  }
}
