// Reads one batch once a second while it runs (k-bench-2). It stops when the batch has ended, when a read fails,
// and when the returned function is called.
//
// Callers: `BenchBatch.tsx`. A test drives it with its own reads and fake timers.
import type { BenchBatch } from "./api";

export function watchBatch(
  read: () => Promise<BenchBatch>,
  onBatch: (batch: BenchBatch) => void,
  onFailure: (error: unknown) => void,
  wait = 1000,
): () => void {
  let live = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const again = async () => {
    try {
      const batch = await read();
      if (!live) return;
      onBatch(batch);
      if (batch.status === "running") timer = setTimeout(again, wait);
    } catch (error) {
      if (live) onFailure(error);
    }
  };
  void again();
  return () => {
    live = false;
    clearTimeout(timer);
  };
}
