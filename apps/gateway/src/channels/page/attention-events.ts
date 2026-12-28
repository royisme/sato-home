// The process-wide "attention changed" signal (evo-a2): any commit that creates, ends or changes the
// delivery of an `ha_requests` row emits it after the commit, and a subscriber turns it into the page's
// `event: attention_changed` stream frame and into the Telegram cards' dismissal sweep. The signal
// carries no room, request id or text, so a subscriber re-reads the database. Callers: `agent/` emits,
// `channels/telegram/telegram-channel.ts` and the conversations door (wired at integration) subscribe.

type Listener = () => void;

const listeners = new Set<Listener>();

/** Never throws: a listener's failure must not fail the committed change that announced itself. */
export function emitAttentionChanged(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // The signal is advisory; the 15 s poll and the next emission cover a failed listener.
    }
  }
}

/** Returns the unsubscribe function. */
export function subscribeAttentionChanged(listener: Listener): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}
