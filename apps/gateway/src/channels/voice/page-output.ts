// The page room publishes its audio output only while a page is in the room (k-pageout-1): a
// published track encodes and sends silence for nobody. Callers: `channels/voice/session.ts` and
// tests.

export type OutputLink = {
  publish(): Promise<void>;
  unpublish(): Promise<void>;
};

/** Serialises page-room audio track publish/unpublish against client presence (k-pageout-1). */
export function presenceOutput(
  link: OutputLink,
  onStage: (stage: string, fields: Record<string, unknown>) => void,
  now: () => number = () => performance.now(),
): { clients(present: boolean): void } {
  let want = false;
  let published = false;
  let steps: Promise<void> = Promise.resolve();

  return {
    clients(present: boolean) {
      want = present;
      steps = steps.then(async () => {
        if (want === published) return;
        if (want) {
          const t = now();
          try {
            await link.publish();
            published = true;
            onStage("voice_output_published", { ms: Math.round(now() - t) });
          } catch {
            onStage("voice_output_failed", { step: "publish" });
          }
          return;
        }
        try {
          await link.unpublish();
          published = false;
          onStage("voice_output_unpublished", {});
        } catch {
          onStage("voice_output_failed", { step: "unpublish" });
        }
      });
    },
  };
}
