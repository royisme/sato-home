// ffmpeg (Homebrew, with libopus) decodes a Telegram voice note to PCM16 mono 16 kHz (s-tg-6,
// docs/telegram-design.md "Voice"): the bytes stay in memory — stdin in, stdout out, never a file.
// The argv is an array, never a shell string (hermes decodes the same way,
// tools/transcription_audio.py:54, 64-73). A missing ffmpeg makes the spawn throw, which the
// caller treats as a decode failure. Callers: `channels/telegram/telegram-channel.ts` and the tests.

/** One decode may run this long before the process is killed. */
export const DECODE_TIMEOUT_MS = 20_000;

/** The first this many characters of ffmpeg's stderr go into the thrown message. */
const STDERR_CHARS = 300;

export async function decodeToPcm16k(
  bytes: Uint8Array,
  options?: { timeoutMs?: number },
): Promise<Int16Array> {
  const timeoutMs = options?.timeoutMs ?? DECODE_TIMEOUT_MS;
  const proc = Bun.spawn(
    ["ffmpeg", "-v", "error", "-i", "pipe:0", "-f", "s16le", "-ac", "1", "-ar", "16000", "pipe:1"],
    { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
  );
  const timer = setTimeout(() => proc.kill(), timeoutMs);
  try {
    try {
      proc.stdin.write(bytes);
      proc.stdin.end();
    } catch {
      /* ffmpeg died before reading it all: the non-zero exit below is the failure */
    }
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).arrayBuffer(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (exitCode !== 0) {
      throw new Error(`ffmpeg exited ${exitCode}: ${stderr.slice(0, STDERR_CHARS)}`);
    }
    return new Int16Array(stdout);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Raw PCM16 mono 16 kHz to an Ogg Opus voice note (s-tg-10), in memory like the decode; hermes'
 * encode argv (gateway/platforms/base.py:74-77) adapted for raw input. An odd byte count: ffmpeg
 * drops the trailing half sample and still encodes.
 */
export async function encodeOggOpus(
  pcm: Uint8Array,
  options?: { timeoutMs?: number },
): Promise<Uint8Array> {
  const timeoutMs = options?.timeoutMs ?? DECODE_TIMEOUT_MS;
  const proc = Bun.spawn(
    [
      "ffmpeg", "-v", "error", "-f", "s16le", "-ar", "16000", "-ac", "1", "-i", "pipe:0",
      "-c:a", "libopus", "-b:a", "32k", "-vbr", "on", "-application", "voip", "-f", "ogg", "pipe:1",
    ],
    { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
  );
  const timer = setTimeout(() => proc.kill(), timeoutMs);
  try {
    try {
      proc.stdin.write(pcm);
      proc.stdin.end();
    } catch {
      /* ffmpeg died before reading it all: the non-zero exit below is the failure */
    }
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).arrayBuffer(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (exitCode !== 0) {
      throw new Error(`ffmpeg exited ${exitCode}: ${stderr.slice(0, STDERR_CHARS)}`);
    }
    return new Uint8Array(stdout);
  } finally {
    clearTimeout(timer);
  }
}
