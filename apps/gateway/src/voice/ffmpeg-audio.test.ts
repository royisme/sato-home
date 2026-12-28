// ffmpeg decoding (`voice/ffmpeg-audio.ts`, s-tg-6): a real local ffmpeg (Homebrew, with libopus)
// turns a 1 s OGG/Opus tone into PCM16 mono 16 kHz, and bytes that are not audio fail. No network,
// no file: the OGG comes off ffmpeg's own stdout through a pipe. Caller: `bun test`.

import { expect, test } from "bun:test";
import { decodeToPcm16k, encodeOggOpus } from "./ffmpeg-audio";

/** A 1 s 440 Hz OGG/Opus tone, exactly what a Telegram voice note is, made by ffmpeg itself. */
async function oneSecondOgg(): Promise<Uint8Array> {
  const make = Bun.spawn(
    ["ffmpeg", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-c:a", "libopus", "-f", "ogg", "pipe:1"],
    { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  );
  const bytes = new Uint8Array(await new Response(make.stdout).arrayBuffer());
  const code = await make.exited;
  if (code !== 0) throw new Error(`could not make the test tone: ffmpeg exited ${code}`);
  return bytes;
}

test("a 1 s OGG/Opus tone decodes to 16000 samples within 5 %", async () => {
  const pcm = await decodeToPcm16k(await oneSecondOgg());
  expect(pcm.length).toBeGreaterThan(16000 * 0.95);
  expect(pcm.length).toBeLessThan(16000 * 1.05);
});

test("bytes that are not audio throw, with ffmpeg's stderr in the message", async () => {
  const bytes = new Uint8Array(2048);
  for (let index = 0; index < bytes.length; index += 1) bytes[index] = (index * 37) % 251;
  const failed = decodeToPcm16k(bytes);
  await expect(failed).rejects.toThrow(/ffmpeg exited/);
});

/** 1 s of a 440 Hz tone as raw PCM16 mono 16 kHz. */
const toneSeconds = (seconds: number): Uint8Array => {
  const samples = new Int16Array(16000 * seconds);
  for (let index = 0; index < samples.length; index += 1) {
    samples[index] = Math.round(8000 * Math.sin((2 * Math.PI * 440 * index) / 16000));
  }
  return new Uint8Array(samples.buffer);
};

test("encodeOggOpus: 1 s of PCM becomes an Ogg that decodes back to 16000 samples within 5 % (s-tg-10)", async () => {
  const ogg = await encodeOggOpus(toneSeconds(1));
  expect(new TextDecoder().decode(ogg.slice(0, 4))).toBe("OggS");
  const pcm = await decodeToPcm16k(ogg);
  expect(pcm.length).toBeGreaterThan(16000 * 0.95);
  expect(pcm.length).toBeLessThan(16000 * 1.05);
});

test("encodeOggOpus: an odd byte count still encodes (ffmpeg drops the half sample)", async () => {
  const pcm = toneSeconds(1);
  const ogg = await encodeOggOpus(pcm.slice(0, pcm.length - 1));
  expect(new TextDecoder().decode(ogg.slice(0, 4))).toBe("OggS");
});
