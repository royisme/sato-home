// Decodes one audio file to 20 ms mono `AudioFrame`s through `ffmpeg` (k-devplay-1, step 2).
// Bytes are pulled from stdout only when the caller asks for the next frame, so a paused sound
// stops reading at its current place. Callers: `channels/voice/session.ts` and the tests.

import { AudioFrame } from "@livekit/rtc-node";

/** Wait this long for the first decoded frame before returning `pending: true`. */
const OPEN_WAIT_MS = 300;
const FRAME_MS = 20;
const MAX_REASON_CHARS = 200;
const EXTRA_BIN_DIRS = ["/opt/homebrew/bin", "/usr/local/bin"];

/** Read-only process handle used by `openAudioFile`; `Bun.spawn` satisfies it. */
export type MediaChild = {
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  exited: Promise<number>;
  kill(): void;
};

/** Clock and process overrides so tests need no ffmpeg or real clock. */
export type OpenAudioDeps = {
  which?(command: string, path: string): string | null;
  envPath?: string;
  spawn?(argv: string[]): MediaChild;
  after?(ms: number, fn: () => void): () => void;
};

/** Pull-based stream of mono 20 ms frames from one decoded file. */
export type MediaFrames = {
  next(): Promise<AudioFrame | undefined>;
  close(): void;
};

export type OpenAudioResult =
  | { ok: true; frames: MediaFrames; pending?: true }
  | { ok: false; reason: string };

const defaultAfter = (ms: number, fn: () => void): (() => void) => {
  const timer = setTimeout(fn, ms);
  return () => clearTimeout(timer);
};

const defaultWhich = (command: string, PATH: string) => Bun.which(command, { PATH });

const defaultSpawn = (argv: string[]): MediaChild =>
  Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });

function firstErrorLine(stderr: string, exitCode: number): string {
  const first = stderr.split(/\r?\n/, 1)[0]?.trim().slice(0, MAX_REASON_CHARS) ?? "";
  if (first.length > 0) return first;
  return exitCode === 0 ? "ffmpeg produced no audio" : `ffmpeg exited with code ${exitCode}`;
}

function createFramePuller(child: MediaChild, sampleRate: number) {
  const samplesPerFrame = Math.round((sampleRate * FRAME_MS) / 1000);
  const frameBytes = samplesPerFrame * 2;
  const reader = child.stdout.getReader();
  let buffered = new Uint8Array(0);
  let eof = false;
  let closed = false;
  let notifyClosed: (() => void) | undefined;
  const closedPromise = new Promise<void>((resolve) => {
    notifyClosed = resolve;
  });

  function takeFrame(exact: boolean): AudioFrame | undefined {
    const usable = exact ? frameBytes : buffered.length - (buffered.length % 2);
    if (usable < 2) return undefined;
    const chunk = new Uint8Array(usable);
    chunk.set(buffered.subarray(0, usable));
    buffered = buffered.subarray(usable);
    const samples = new Int16Array(chunk.buffer);
    return new AudioFrame(samples, sampleRate, 1, samples.length);
  }

  async function pullNext(): Promise<AudioFrame | undefined> {
    while (!closed) {
      if (buffered.length >= frameBytes) return takeFrame(true);
      if (eof) return takeFrame(false);
      const read = await Promise.race([
        reader.read(),
        closedPromise.then(() => ({ done: true as const, value: undefined })),
      ]);
      if (closed) return undefined;
      if (read.done) {
        eof = true;
        return takeFrame(false);
      }
      if (read.value.byteLength === 0) continue;
      const merged = new Uint8Array(buffered.length + read.value.byteLength);
      merged.set(buffered);
      merged.set(read.value, buffered.length);
      buffered = merged;
    }
    return undefined;
  }

  return {
    pullNext,
    close() {
      if (closed) return;
      closed = true;
      notifyClosed?.();
      void reader.cancel().catch(() => {});
      try {
        child.kill();
      } catch {
        /* child already exited */
      }
    },
  };
}

/**
 * Decodes `path` with `ffmpeg` at `sampleRate` mono s16le without a shell. Returns as soon as the
 * first 20 ms frame arrives, the child exits, or 300 ms elapses, whichever comes first.
 */
export async function openAudioFile(
  path: string,
  sampleRate: number,
  deps?: OpenAudioDeps,
): Promise<OpenAudioResult> {
  const pathParts = [deps?.envPath ?? process.env.PATH ?? "", ...EXTRA_BIN_DIRS].filter(Boolean);
  const ffmpeg = (deps?.which ?? defaultWhich)("ffmpeg", pathParts.join(":"));
  if (ffmpeg === null) return { ok: false, reason: "ffmpeg is not on the host" };

  const argv = [
    ffmpeg, "-nostdin", "-v", "error", "-i", path, "-vn", "-f", "s16le", "-ac", "1", "-ar", String(sampleRate), "pipe:1",
  ];
  const child = (deps?.spawn ?? defaultSpawn)(argv);
  const stderrPromise = new Response(child.stderr).text().catch(() => "");
  const puller = createFramePuller(child, sampleRate);

  let firstFrame: AudioFrame | undefined;
  let inFlight: Promise<AudioFrame | undefined> | undefined = puller.pullNext().then((frame) => {
    inFlight = undefined;
    if (frame !== undefined) firstFrame = frame;
    return frame;
  });

  const frames: MediaFrames = {
    async next() {
      if (firstFrame !== undefined) {
        const frame = firstFrame;
        firstFrame = undefined;
        return frame;
      }
      if (inFlight !== undefined) return await inFlight;
      return await puller.pullNext();
    },
    close() {
      firstFrame = undefined;
      puller.close();
    },
  };

  type Outcome =
    | { kind: "frame" }
    | { kind: "exited"; exitCode: number }
    | { kind: "timeout" };

  let cancelTimer: (() => void) | undefined;
  const timeoutPromise = new Promise<Outcome>((resolve) => {
    cancelTimer = (deps?.after ?? defaultAfter)(OPEN_WAIT_MS, () => resolve({ kind: "timeout" }));
  });
  const firstOrExitPromise: Promise<Outcome> = Promise.race([
    inFlight.then(async (frame): Promise<Outcome> =>
      frame !== undefined ? { kind: "frame" } : { kind: "exited", exitCode: await child.exited },
    ),
    child.exited.then((exitCode): Outcome => ({ kind: "exited", exitCode })),
  ]);

  const outcome = await Promise.race([firstOrExitPromise, timeoutPromise]);
  cancelTimer?.();

  if (outcome.kind === "frame") return { ok: true, frames };
  if (outcome.kind === "timeout") return { ok: true, frames, pending: true };

  // Child exited before any frame resolved: if it succeeded cleanly, yield once so an already-queued
  // stdout chunk finishes decoding before deciding no audio came out.
  if (outcome.exitCode === 0) {
    const maybeFrame = inFlight === undefined ? firstFrame : await Promise.race([inFlight, Promise.resolve(undefined)]);
    if (maybeFrame !== undefined) return { ok: true, frames };
  }

  frames.close();
  const stderr = await stderrPromise;
  return { ok: false, reason: firstErrorLine(stderr, outcome.exitCode) };
}
