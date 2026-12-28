// The binary contract of packages/protocol/README.md, proven against the real encoder: Playback
// builds frames on a real SQLite row, and parseFrame below is written only from the README rules —
// a 12-byte header of three big-endian u32 fields, then little-endian signed PCM16 samples.

import { expect, test } from "bun:test";
import { openDb } from "../src/db/open";
import { Playback } from "../src/voice/playback";

type Sent = Uint8Array | string;

/** README rules only: u32 `generation`, `utteranceId`, `seq` big-endian at 0, 4, 8; PCM16 after byte 12. */
function parseFrame(frame: Uint8Array): { generation: number; utteranceId: number; seq: number; samples: number[] } {
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const samples: number[] = [];
  for (let offset = 12; offset + 2 <= frame.byteLength; offset += 2) samples.push(view.getInt16(offset, true));
  return { generation: view.getUint32(0), utteranceId: view.getUint32(4), seq: view.getUint32(8), samples };
}

/** The samples as a TTS stream delivers them: little-endian signed PCM16 bytes. */
function pcm16(samples: number[]): Uint8Array {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  samples.forEach((sample, index) => view.setInt16(index * 2, sample, true));
  return bytes;
}

test("a frame the encoder builds parses by the README rules alone", async () => {
  const db = await openDb(":memory:");
  const sent: Sent[] = [];
  const playback = new Playback({ send: (message) => sent.push(message), database: db.database });

  const utteranceId = await playback.begin();
  await playback.sentence("Hello there.");
  playback.audio(pcm16([0, 1, -1, 32767, -32768]));
  playback.audio(pcm16([-2, 300]));
  const frames = sent.filter((message): message is Uint8Array => typeof message !== "string");
  expect(frames).toHaveLength(2);
  expect(parseFrame(frames[0])).toEqual({ generation: playback.currentGeneration, utteranceId, seq: 0, samples: [0, 1, -1, 32767, -32768] });
  expect(parseFrame(frames[1])).toEqual({ generation: playback.currentGeneration, utteranceId, seq: 1, samples: [-2, 300] });

  // A stop bumps the generation: the next utterance's frames carry the new one and restart seq at zero.
  await playback.stop();
  const next = await playback.begin();
  await playback.sentence("Second reply.");
  playback.audio(pcm16([7]));
  const after = sent.filter((message): message is Uint8Array => typeof message !== "string");
  expect(after).toHaveLength(3);
  expect(parseFrame(after[2])).toEqual({ generation: playback.currentGeneration, utteranceId: next, seq: 0, samples: [7] });
  expect(parseFrame(after[2]).generation).toBeGreaterThan(parseFrame(frames[0]).generation);

  await db.close();
});
