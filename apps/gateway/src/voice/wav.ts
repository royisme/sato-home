// The 16 kHz mono PCM16 RIFF/WAVE wrapper shared by batch transcription, local Cohere upload
// and the Gemini decision judge. Pure: no I/O, no config, nothing a test replaces.

/** A RIFF/WAVE file of the samples: PCM format 1, 1 channel, 16000 Hz, 16 bits, little-endian. */
export function wav(pcm: Int16Array): Uint8Array {
  const dataBytes = pcm.length * 2;
  const bytes = new Uint8Array(44 + dataBytes);
  const view = new DataView(bytes.buffer);
  bytes.set(Buffer.from("RIFF"), 0);
  view.setUint32(4, 36 + dataBytes, true); // every byte after this field
  bytes.set(Buffer.from("WAVEfmt "), 8); // the two chunk tags that follow it
  view.setUint32(16, 16, true); // the format chunk, 16 bytes: PCM, one channel, 16 kHz,
  view.setUint16(20, 1, true); // 32000 bytes a second, 2 bytes a frame, 16 bits
  view.setUint16(22, 1, true);
  view.setUint32(24, 16_000, true);
  view.setUint32(28, 16_000 * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  bytes.set(Buffer.from("data"), 36);
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < pcm.length; i++) view.setInt16(44 + i * 2, pcm[i], true);
  return bytes;
}
