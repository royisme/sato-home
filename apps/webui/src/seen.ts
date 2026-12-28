// The newest seq the owner has seen in each room (k-pageview-1), kept in this browser's
// `localStorage` under one key per conversation. There is no server read marker, so another browser
// starts with everything unread. A seen seq never goes down.
//
// Callers: `Room.tsx` marks the open room's newest shown line; `App.tsx` re-renders through
// `subscribe`/`version`; `rows.ts` reads `isUnread` for the sidebar. A test passes its
// own `Storage`.

/** The slice of `Storage` this uses. */
export type SeenStorage = Pick<Storage, "getItem" | "setItem">;

/** The key of one conversation's seen seq. */
const keyOf = (conv: string): string => `homeagent.chat.seen.${conv}`;

/** A room is unread when its newest line is past the one the owner has seen. */
export const isUnread = (lastSeq: number, seenSeq: number): boolean => lastSeq > seenSeq;

/** The newest seq of the lines actually shown in a room, or 0 when no lines are shown. */
export function newestShownSeq(lines: readonly { seq: number }[]): number {
  let max = 0;
  for (const line of lines) {
    if (line.seq > max) max = line.seq;
  }
  return max;
}

export function createSeen(storage: SeenStorage) {
  const listeners = new Set<() => void>();
  let version = 0;

  /** The seen seq of a conversation; 0 when none is stored or the stored text is not a seq. */
  const seenSeq = (conv: string): number => {
    const stored = Number(storage.getItem(keyOf(conv)));
    return Number.isInteger(stored) && stored > 0 ? stored : 0;
  };

  return {
    seenSeq,
    /** Records `seq` as seen unless a higher seq is already stored. */
    markSeen(conv: string, seq: number): void {
      if (seq <= seenSeq(conv)) return;
      storage.setItem(keyOf(conv), String(seq));
      version += 1;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** Changes after every mark, so a reader re-renders. */
    version: () => version,
  };
}

export type Seen = ReturnType<typeof createSeen>;
