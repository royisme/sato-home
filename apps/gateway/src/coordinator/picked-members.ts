// Who answers one owner message, one turn at a time (k-bot-1): the picked identities that are still
// members when their turn would start, in the order picked, then the butler when none ran. A pick that
// is no longer a member is written to the journal as a `member_unavailable` row (evo-0a), so the page
// shows what was not delivered. The row is written before the next turn starts, so it stands above that
// turn's reply and a failure of the turn cannot lose it.
//
// Caller: `coordinator/intake.ts`, which runs each yielded identity's turn. A test drives it through
// intake with a scripted `talk` and `isMember`.

import { isThread, type Conv, type Journal, type MemberUnavailable, type ThreadConv } from "./journal";

export type PickedMembersDeps = {
  journal: Pick<Journal, "add">;
  /** Whether a bot is a member of the thread now (`membersOf`, k-bot-1); absent: no bot is. */
  isMember?(conv: ThreadConv, name: string): boolean;
  onStage?(stage: string, fields?: Record<string, unknown>): void;
};

/**
 * Yields `butler` or a bot's name for each turn of the message at `seq`. `ran`: a turn of it already ran,
 * so the butler does not step in. `ended`: a cut or a stopping host ends the sequence after a turn.
 */
export async function* answerers(
  deps: PickedMembersDeps,
  conv: Conv,
  seq: number,
  picked: readonly string[],
  ran: boolean,
  ended: () => boolean,
): AsyncIterable<string> {
  const missing: string[] = [];
  const record = async (fallbackButler: boolean): Promise<void> => {
    if (missing.length === 0) return;
    const names = missing.splice(0);
    const facts: MemberUnavailable = { replyTo: seq, names, reason: "not_member", fallbackButler };
    // The text is the names alone: the page's own catalog words the line.
    await deps.journal.add({ kind: "member_unavailable", conv, payload: { text: names.join(", "), ...facts } });
  };
  let turnRan = ran;
  for (const [index, name] of [...picked, "butler"].entries()) {
    const last = index === picked.length;
    if (turnRan && (ended() || last)) break;
    if (name !== "butler" && !(isThread(conv) && deps.isMember?.(conv, name) === true)) {
      deps.onStage?.("bot_missing", { conv, bot: name });
      missing.push(name);
      continue;
    }
    // The last butler is reached only when no turn ran: it answers in the picked ones' place.
    await record(last);
    turnRan = true;
    yield name;
  }
  await record(false);
}
