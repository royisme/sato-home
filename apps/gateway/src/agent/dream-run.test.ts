// Purpose: the dream's due check uses the local hour and local day.
import { expect, test } from "bun:test";
import { DREAM_HOUR, dreamDue, maybeDream } from "./dream-run";

test("dreamDue is true once per local day after the dream hour", () => {
  const at = (hour: number, day = 5) => new Date(2026, 10, day, hour).getTime();
  expect(dreamDue(at(DREAM_HOUR - 1), undefined)).toBe(false);
  expect(dreamDue(at(DREAM_HOUR), undefined)).toBe(true);
  expect(dreamDue(at(9), at(3))).toBe(false);
  expect(dreamDue(at(3, 6), at(9, 5))).toBe(true);
  expect(dreamDue(at(3), at(22, 4))).toBe(true);
});

// Purpose: the day gate is claimed before the first await, and a running pass is detached.
test("concurrent ticks and a pending run start only one dream", async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  let runs = 0;
  const gate = { running: false };
  const deps = {
    gate, now: () => new Date(2026, 10, 5, 3, 12).getTime(),
    readState: async () => ({}),
    run: async () => { runs++; await pending; return { status: "applied" }; },
  };
  expect(await Promise.all([maybeDream(deps), maybeDream(deps)])).toEqual(["started", "running"]);
  await Promise.resolve();
  expect(runs).toBe(1);
  expect(await maybeDream(deps)).toBe("running");
  release();
  await Bun.sleep(0);
  expect(await maybeDream(deps)).toBe("not_due");
});
