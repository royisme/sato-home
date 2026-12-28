// Each of the six busy rows of design K6 gives its own action, and an input no row covers is refused (k-coord-1).
import { expect, test } from "bun:test";
import { BUSY_RULES, decide } from "./busy";

test("each K6 row gives its action", () => {
  expect(BUSY_RULES).toHaveLength(6);
  expect(decide("owner", "text", "idle")).toBe("start");
  expect(decide("owner", "text", "replying")).toBe("queue");
  expect(decide("owner", "voice", "replying")).toBe("cut_and_start");
  expect(decide("wake", "none", "idle")).toBe("start");
  expect(decide("wake", "voice", "replying")).toBe("wait_idle");
  expect(decide("wake", "voice", "owner_speaking")).toBe("wait_idle");
  expect(decide("noise", "voice", "replying")).toBe("play_on");
});

test("an input no row covers throws", () => {
  expect(() => decide("noise", "text", "idle")).toThrow("no busy rule");
});
