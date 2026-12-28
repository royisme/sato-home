// Purpose: seam tests for presenceOutput (k-pageout-1): serialised publish/unpublish on page client presence, flap coalescing, failure recovery, and stage lines, without a LiveKit server.

import { describe, expect, it } from "bun:test";
import { presenceOutput } from "./page-output";

const flushAsync = async () => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

describe("presenceOutput (k-pageout-1)", () => {
  it("clients(true) calls publish once and stages voice_output_published with ms from now, and a second clients(true) is a no-op", async () => {
    // Purpose: the first page joining publishes the track once and records the publish latency, while a duplicate clients(true) makes no call; also runs the default now() once.
    const defaultStages: Array<{ stage: string; fields: Record<string, unknown> }> = [];
    const defaultOut = presenceOutput(
      { publish: async () => {}, unpublish: async () => {} },
      (stage, fields) => defaultStages.push({ stage, fields }),
    );
    defaultOut.clients(true);
    await flushAsync();
    expect(defaultStages).toHaveLength(1);
    expect(defaultStages[0]?.stage).toBe("voice_output_published");
    expect(typeof defaultStages[0]?.fields.ms).toBe("number");

    let publishes = 0;
    let unpublishes = 0;
    const stages: Array<{ stage: string; fields: Record<string, unknown> }> = [];
    const times = [100, 142.4];
    const out = presenceOutput(
      {
        publish: async () => { publishes += 1; },
        unpublish: async () => { unpublishes += 1; },
      },
      (stage, fields) => stages.push({ stage, fields }),
      () => times.shift() ?? 200,
    );

    out.clients(true);
    await flushAsync();
    expect(publishes).toBe(1);
    expect(unpublishes).toBe(0);
    expect(stages).toEqual([{ stage: "voice_output_published", fields: { ms: 42 } }]);

    out.clients(true);
    await flushAsync();
    expect(publishes).toBe(1);
    expect(unpublishes).toBe(0);
    expect(stages).toEqual([{ stage: "voice_output_published", fields: { ms: 42 } }]);
  });

  it("clients(false) after publish calls unpublish once and stages voice_output_unpublished", async () => {
    // Purpose: when the last page leaves after publishing, the track is unpublished once and voice_output_unpublished {} is staged.
    let publishes = 0;
    let unpublishes = 0;
    const stages: Array<{ stage: string; fields: Record<string, unknown> }> = [];
    const out = presenceOutput(
      {
        publish: async () => { publishes += 1; },
        unpublish: async () => { unpublishes += 1; },
      },
      (stage, fields) => stages.push({ stage, fields }),
      () => 10,
    );

    out.clients(true);
    await flushAsync();
    out.clients(false);
    await flushAsync();

    expect(publishes).toBe(1);
    expect(unpublishes).toBe(1);
    expect(stages).toEqual([
      { stage: "voice_output_published", fields: { ms: 0 } },
      { stage: "voice_output_unpublished", fields: {} },
    ]);
  });

  it("coalesces a leave-and-rejoin flap while publish is pending into one publish and no unpublish", async () => {
    // Purpose: queued steps check want against published when they run, so clients(false) then clients(true) during a pending publish makes no extra call.
    let publishes = 0;
    let unpublishes = 0;
    let resolvePublish!: () => void;
    const stages: Array<{ stage: string; fields: Record<string, unknown> }> = [];
    const out = presenceOutput(
      {
        publish: () => {
          publishes += 1;
          return new Promise<void>((resolve) => { resolvePublish = resolve; });
        },
        unpublish: async () => { unpublishes += 1; },
      },
      (stage, fields) => stages.push({ stage, fields }),
      () => 50,
    );

    out.clients(true);
    await flushAsync();
    expect(publishes).toBe(1);

    out.clients(false);
    out.clients(true);
    resolvePublish();
    await flushAsync();

    expect(publishes).toBe(1);
    expect(unpublishes).toBe(0);
    expect(stages).toEqual([{ stage: "voice_output_published", fields: { ms: 0 } }]);
  });

  it("stages voice_output_failed on a rejected publish and retries on the next clients(true)", async () => {
    // Purpose: a failed publish leaves published false, stages voice_output_failed { step: "publish" }, and allows the next clients(true) to call publish again.
    let publishes = 0;
    const stages: Array<{ stage: string; fields: Record<string, unknown> }> = [];
    const out = presenceOutput(
      {
        publish: async () => {
          publishes += 1;
          if (publishes === 1) throw new Error("publish boom");
        },
        unpublish: async () => {},
      },
      (stage, fields) => stages.push({ stage, fields }),
      () => 10,
    );

    out.clients(true);
    await flushAsync();
    expect(publishes).toBe(1);
    expect(stages).toEqual([{ stage: "voice_output_failed", fields: { step: "publish" } }]);

    out.clients(true);
    await flushAsync();
    expect(publishes).toBe(2);
    expect(stages).toEqual([
      { stage: "voice_output_failed", fields: { step: "publish" } },
      { stage: "voice_output_published", fields: { ms: 0 } },
    ]);
  });

  it("stages voice_output_failed on a rejected unpublish and retries on the next clients(false)", async () => {
    // Purpose: a failed unpublish keeps published true, stages voice_output_failed { step: "unpublish" }, and allows the next clients(false) to call unpublish again.
    let unpublishes = 0;
    const stages: Array<{ stage: string; fields: Record<string, unknown> }> = [];
    const out = presenceOutput(
      {
        publish: async () => {},
        unpublish: async () => {
          unpublishes += 1;
          if (unpublishes === 1) throw new Error("unpublish boom");
        },
      },
      (stage, fields) => stages.push({ stage, fields }),
      () => 10,
    );

    out.clients(true);
    await flushAsync();
    out.clients(false);
    await flushAsync();
    expect(unpublishes).toBe(1);
    expect(stages).toEqual([
      { stage: "voice_output_published", fields: { ms: 0 } },
      { stage: "voice_output_failed", fields: { step: "unpublish" } },
    ]);

    out.clients(false);
    await flushAsync();
    expect(unpublishes).toBe(2);
    expect(stages).toEqual([
      { stage: "voice_output_published", fields: { ms: 0 } },
      { stage: "voice_output_failed", fields: { step: "unpublish" } },
      { stage: "voice_output_unpublished", fields: {} },
    ]);
  });
});
