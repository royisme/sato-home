// Purpose: tests openAudioFile outcomes (first frame, child exit error, 300ms pending), on-demand reads, close, and argv without ffmpeg.

import { describe, expect, test } from "bun:test";
import { openAudioFile, type MediaChild } from "./media-file";

function fakeChild(options?: {
  onPull?(controller: ReadableStreamDefaultController<Uint8Array>, pullCount: number): void;
  stderr?: string;
  onKill?(): void;
}): { child: MediaChild; resolveExit: (code: number) => void; pulls: () => number } {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let pulls = 0;
  let exitedResolve!: (code: number) => void;
  const exited = new Promise<number>((resolve) => {
    exitedResolve = resolve;
  });

  const stdout = new ReadableStream<Uint8Array>({
    start(ctrl) {
      controller = ctrl;
    },
    pull(ctrl) {
      pulls += 1;
      options?.onPull?.(ctrl, pulls);
    },
  });

  const stderr = new ReadableStream<Uint8Array>({
    start(ctrl) {
      if (options?.stderr !== undefined) {
        ctrl.enqueue(new TextEncoder().encode(options.stderr));
      }
      ctrl.close();
    },
  });

  return {
    child: {
      stdout,
      stderr,
      exited,
      kill() {
        options?.onKill?.();
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      },
    },
    resolveExit: exitedResolve,
    pulls: () => pulls,
  };
}

function pcmFrameBytes(sampleRate: number, fillValue: number): Uint8Array {
  const samples = Math.round((sampleRate * 20) / 1000);
  const ints = new Int16Array(samples);
  ints.fill(fillValue);
  return new Uint8Array(ints.buffer);
}

describe("openAudioFile", () => {
  // Purpose: returns not-available reason when ffmpeg is missing from PATH + homebrew/local dirs, exercising default which/env.
  test("returns refusal when ffmpeg is absent under default which", async () => {
    let seenPath = "";
    const missing = await openAudioFile("/Users/alice/sleep.mp3", 24000, {
      envPath: "/Users/alice/empty-bin",
      which(command, path) {
        seenPath = `${command}:${path}`;
        return null;
      },
    });
    expect(missing).toEqual({ ok: false, reason: "ffmpeg is not on the host" });
    expect(seenPath).toBe("ffmpeg:/Users/alice/empty-bin:/opt/homebrew/bin:/usr/local/bin");

    // Default Bun.which + clock check (T13): empty envPath finds real ffmpeg if installed cleanly or returns missing, never throws.
    const realWhichMissing = await openAudioFile("/Users/alice/nonexistent-test.wav", 24000, {
      envPath: "/nonexistent-bin",
      spawn: () => {
        const fake = fakeChild({ stderr: "missing file\n" });
        fake.resolveExit(1);
        return fake.child;
      },
    });
    expect(realWhichMissing.ok === false).toBe(true);
  });

  // Purpose: verifies ffmpeg argv array (step 2b), first-frame return, and lazy stdout reads only when next() is called.
  test("starts exact ffmpeg argv and reads stdout only when the next frame is requested", async () => {
    const sampleRate = 24000;
    let capturedArgv: string[] = [];
    let killed = false;
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    const frame1 = pcmFrameBytes(sampleRate, 111);
    const frame2 = pcmFrameBytes(sampleRate, 222);

    const stdout = new ReadableStream<Uint8Array>(
      {
        start(ctrl) {
          streamController = ctrl;
          ctrl.enqueue(frame1);
        },
      },
      { highWaterMark: 0 },
    );
    const stderr = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.close();
      },
    });
    let exitResolve!: (code: number) => void;
    const exited = new Promise<number>((resolve) => {
      exitResolve = resolve;
    });

    const opened = await openAudioFile("/Users/alice/rain.ogg", sampleRate, {
      which: () => "/opt/homebrew/bin/ffmpeg",
      spawn(argv) {
        capturedArgv = argv;
        return {
          stdout,
          stderr,
          exited,
          kill() {
            killed = true;
          },
        };
      },
    });

    expect(capturedArgv).toEqual([
      "/opt/homebrew/bin/ffmpeg",
      "-nostdin",
      "-v",
      "error",
      "-i",
      "/Users/alice/rain.ogg",
      "-vn",
      "-f",
      "s16le",
      "-ac",
      "1",
      "-ar",
      "24000",
      "pipe:1",
    ]);
    expect(opened.ok).toBe(true);
    if (!opened.ok) throw new Error("expected ok");
    expect(opened.pending).toBeUndefined();

    // First next() consumes already-opened frame 1 without asking for frame 2 yet.
    const f1 = await opened.frames.next();
    expect(f1?.samplesPerChannel).toBe(480);
    expect(f1?.channels).toBe(1);
    expect(f1?.sampleRate).toBe(24000);
    expect(f1?.data[0]).toBe(111);

    // Asking for frame 2 pulls from stdout when awaited, then yields frame 2.
    let pulled = false;
    const f2Promise = opened.frames.next().then((frame) => {
      pulled = true;
      return frame;
    });
    await Promise.resolve();
    expect(pulled).toBe(false);
    streamController.enqueue(frame2);
    const f2 = await f2Promise;
    expect(f2?.data[0]).toBe(222);

    // Pause simulation: close ends the child and subsequent reads return undefined.
    opened.frames.close();
    expect(killed).toBe(true);
    expect(await opened.frames.next()).toBeUndefined();
    exitResolve(0);
  });

  // Purpose: returns ok:false with the first line of stderr capped at 200 chars when the child exits before any frame.
  test("returns first stderr line capped at 200 chars when child exits before first frame", async () => {
    const longLine = "E".repeat(250);
    const { child, resolveExit } = fakeChild({
      stderr: `${longLine}\nsecond error line\n`,
    });

    const promise = openAudioFile("/Users/alice/bad.mp3", 24000, {
      which: () => "ffmpeg",
      spawn: () => child,
    });
    resolveExit(1);

    const res = await promise;
    expect(res).toEqual({ ok: false, reason: "E".repeat(200) });
  });

  // Purpose: returns pending:true after 300ms when neither a frame nor exit has arrived, then yields a later frame cleanly.
  test("returns pending:true after 300ms and delivers the delayed first frame on next()", async () => {
    let fireTimer: (() => void) | undefined;
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    const stdout = new ReadableStream<Uint8Array>({
      start(ctrl) {
        streamController = ctrl;
      },
    });
    const stderr = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.close();
      },
    });
    const exited = new Promise<number>(() => {});

    const openedPromise = openAudioFile("/Users/alice/slow.flac", 24000, {
      which: () => "ffmpeg",
      spawn: () => ({ stdout, stderr, exited, kill() {} }),
      after(ms, fn) {
        expect(ms).toBe(300);
        fireTimer = fn;
        return () => {};
      },
    });

    await Promise.resolve();
    fireTimer?.();
    const res = await openedPromise;
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error("expected ok");
    expect(res.pending).toBe(true);

    const lateFramePromise = res.frames.next();
    streamController.enqueue(pcmFrameBytes(24000, 777));
    const frame = await lateFramePromise;
    expect(frame?.data[0]).toBe(777);
    res.frames.close();
  });
});
