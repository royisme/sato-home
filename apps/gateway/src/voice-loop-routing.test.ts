// The routing keeps the announcements on the newest connection and hands them to the newest one left;
// a page Turn goes through the spoken-approval hook.
import { expect, test } from "bun:test";
import { interceptFor, TurnRouting } from "./voice-loop";
import type { Turn } from "./voice/turn";

/** A Turn that only records what the routing asked of it. */
type FakeTurn = Turn & { spoke: number };

const fakeTurn = (): FakeTurn => {
  const turn = {
    spoke: 0,
    activity: "idle" as const,
    speak: async () => {
      turn.spoke += 1;
      return "played" as const;
    },
  };
  return turn as unknown as FakeTurn;
};

/** The announcement's text: the fake Turn never reads it. */
const deltas = async function* () {
  yield "the task is done";
};

test("the newest Turn takes the routing; when it ends, the newest one that is left takes over", async () => {
  const older = fakeTurn();
  const newer = fakeTurn();

  // The newest connection ends: the older one is still connected, so it takes the routing.
  const first = new TurnRouting();
  first.add(older);
  first.add(newer);
  first.drop(newer);
  expect(first.current).toBe(older);
  expect(await first.speak(deltas())).toBe("played");
  expect(older.spoke).toBe(1);
  expect(newer.spoke).toBe(0);

  // The older one ends while the newest is routing: the routing does not change.
  const second = new TurnRouting();
  second.add(older);
  second.add(newer);
  second.drop(older);
  expect(second.current).toBe(newer);
  expect(await second.speak(deltas())).toBe("played");
  expect(newer.spoke).toBe(1);
  expect(older.spoke).toBe(1);

  // Both are gone: the announcement has nowhere to go, so it answers "interrupted".
  const third = new TurnRouting();
  third.add(older);
  third.add(newer);
  third.drop(newer);
  third.drop(older);
  expect(third.current).toBeUndefined();
  expect(await third.speak(deltas())).toBe("interrupted");
});

test("a page Turn still goes through the spoken-approval window", async () => {
  const seen: string[] = [];
  const oral = { interceptFinal: async (final: { text: string }) => { seen.push(final.text); return "consumed" as const; } };
  const page = interceptFor(oral);
  expect(await page.interceptFinal!({ text: "好", speechStartMs: 0 })).toBe("consumed");
  expect(seen).toEqual(["好"]);
});
