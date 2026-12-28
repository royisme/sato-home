// The one global desktop lease (section 15.3): one holder, a second is refused and never queued;
// owner input pauses automation; a bare spoken stop freezes it until the owner says what to stop.

export class DesktopRefused extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "DesktopRefused";
  }
}

/** The fact the controller gets after a bare stop; it decides how to ask the owner. */
export type FreezeFact = {
  status: "needs_owner_confirmation";
  frozen: true;
  holderId: string | undefined;
  fact: string;
};

export type DesktopLease = {
  acquire(holderId: string): string | undefined;
  release(holderId: string): void;
  onOwnerInput(): void;
  freezeByStop(): FreezeFact;
  clearFreeze(): void;
  /** The refusal reason, or `undefined` when this holder may act now. */
  check(holderId: string): string | undefined;
  assertCanAct(holderId: string): void;
  readonly holderId: string | undefined;
  readonly frozen: boolean;
};

export function createDesktopLease(options: { ownerPauseMs?: number; now?: () => number } = {}): DesktopLease {
  const ownerPauseMs = options.ownerPauseMs ?? 30_000;
  const now = options.now ?? Date.now;
  let holder: string | undefined;
  let frozen = false;
  let pausedUntil = 0;

  const blocked = (): string | undefined => {
    if (frozen) return "desktop frozen by a stop: waiting for the owner";
    if (now() < pausedUntil) return "owner is using the desktop: automation paused";
    return undefined;
  };

  const check = (holderId: string): string | undefined =>
    blocked() ?? (holder === holderId ? undefined : "desktop lease not held by this holder");

  return {
    acquire(holderId) {
      const why = blocked();
      if (why) return why;
      if (holder !== undefined && holder !== holderId) return `desktop lease held by ${holder}: refused, not queued`;
      holder = holderId;
      return undefined;
    },
    release(holderId) {
      if (holder === holderId) holder = undefined;
    },
    onOwnerInput() {
      holder = undefined;
      pausedUntil = now() + ownerPauseMs;
    },
    freezeByStop() {
      frozen = true;
      return {
        status: "needs_owner_confirmation",
        frozen: true,
        holderId: holder,
        fact: `A bare stop arrived while a desktop action${holder ? ` by ${holder}` : ""} could run; desktop actions are frozen until the owner says what to stop.`,
      };
    },
    clearFreeze() {
      frozen = false;
    },
    check,
    assertCanAct(holderId) {
      const why = check(holderId);
      if (why) throw new DesktopRefused(why);
    },
    get holderId() {
      return holder;
    },
    get frozen() {
      return frozen;
    },
  };
}
