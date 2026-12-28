// Verifies the room's drawer lists who answers in order (the butler, then the space's members as listed) and an
// agent line's Copy writes the markdown source the row renders from (k-webui-6, acceptance 2, 4 and 11).
import { describe, expect, it } from "vitest";
import type { ChatLine } from "../src/api";
import type { RoutineItem } from "../src/library";
import { answerers, followupRows, withNames } from "../src/RoomDetails";
import { threadAgent } from "../src/rows";
import { copyText } from "../src/Timeline";

describe("room details", () => {
  const room = threadAgent({ conv: "thread:露营", name: "露营", lastSeq: 4, last: null });

  it("puts the butler with the room's avatar first, then each member in the order the space lists them", () => {
    const list = answerers(room, ["b", "a"], "zh");
    expect(list.map((each) => [each.name, each.member])).toEqual([
      ["管家", null],
      ["b", "b"],
      ["a", "a"],
    ]);
    expect(list[0]?.profile).toBe(room);
    expect(answerers(room, [], "en").map((each) => each.name)).toEqual(["Butler"]);
  });

  it("names the butler and the members in the intro's line", () => {
    expect(withNames(["a", "b"], "en")).toBe("With Butler, a, b");
  });

  it("states a space's follow-ups read-only: title or first line, schedule, verbatim reason, state (evo-c1)", () => {
    const titled: RoutineItem = {
      id: "r1",
      title: "Oven check",
      text: "Check the oven.",
      dueAt: 1,
      due: "2026-12-14 09:00",
      repeat: "once",
      enabled: true,
      reason: "owner asked at breakfast",
      revision: 2,
    };
    const untitled: RoutineItem = {
      id: "r2",
      text: "First line\nsecond line",
      dueAt: 1,
      due: "2026-12-14 08:30",
      repeat: "daily",
      repeatTime: "08:30",
      enabled: false,
    };
    expect(followupRows([titled, untitled], "en")).toEqual([
      {
        id: "r1",
        title: "Oven check",
        line: "Once at 2026-12-14 09:00",
        reason: "owner asked at breakfast",
        enabled: true,
      },
      { id: "r2", title: "First line", line: "off · Every day at 08:30", enabled: false },
    ]);
    expect(followupRows([titled], "zh")[0]?.reason).toBe("owner asked at breakfast");
    expect(followupRows([], "en")).toEqual([]);
  });

  it("copies an agent line's markdown source unchanged", () => {
    const text = "## Route\n\n- **tent**\n- `stove`\n\n| a | b |\n| --- | --- |\n| 1 | 2 |";
    const line: ChatLine = { seq: 2, at: 1, kind: "agent_said", text, missing: 0, speaker: "a" };
    expect(copyText(line)).toBe(text);
  });
});
