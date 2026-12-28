// The threads routes against a newer gateway (evo-0a): a line kind this page does not know never costs
// the room or the space list, and a `member_unavailable` line reads as one sentence.
import { describe, expect, it } from "vitest";
import { createChatApi } from "../src/api";
import { eventText } from "../src/rows";

type Row = {
  seq: number;
  at: number;
  kind: string;
  text: string | number;
  missing: number;
  replyTo?: number;
  names?: string[] | string;
  reason?: string;
  fallbackButler?: boolean;
  handoff?: { id: string; origSeq: number; callerSeq?: number; target?: string; phase: string; state?: string };
};
type Space = { conv: string; name: string; lastSeq: number; last: { kind: string; at: number; text: string } };
type Answer = { lines: readonly Row[]; older: boolean; newer: boolean } | { conversations: readonly Space[] };
const answering = (body: Answer) => createChatApi({ fetch: async () => Response.json(body), token: () => "t" });
const said = { seq: 1, at: 1000, kind: "agent_said", text: "hi", missing: 0 };
const unavailable = {
  seq: 3,
  at: 3000,
  kind: "member_unavailable",
  text: "a, b",
  missing: 0,
  replyTo: 2,
  names: ["a", "b"],
  reason: "not_member",
  fallbackButler: true,
};

describe("chat/unknown lines", () => {
  it("leaves out a line of an unknown kind and keeps the others", async () => {
    const api = answering({
      lines: [said, { seq: 2, at: 2000, kind: "from_later", text: "?", missing: 0 }, { ...said, seq: 4 }],
      older: true,
      newer: false,
    });
    await expect(api.lines("c")).resolves.toEqual({ lines: [said, { ...said, seq: 4 }], older: true, newer: false });
  });

  it("still refuses a malformed line of a known kind", async () => {
    const api = answering({ lines: [{ ...said, text: 7 }], older: false, newer: false });
    await expect(api.lines("c")).rejects.toThrow("unexpected answer from /api/conversations/lines");
    const bad = answering({ lines: [{ ...unavailable, names: "a" }], older: false, newer: false });
    await expect(bad.lines("c")).rejects.toThrow("unexpected answer from /api/conversations/lines");
  });

  it("lists a space whose newest line is of an unknown kind", async () => {
    const api = answering({
      conversations: [{ conv: "c", name: "Main", lastSeq: 2, last: { kind: "from_later", at: 2000, text: "?" } }],
    });
    await expect(api.list()).resolves.toEqual([
      { conv: "c", name: "Main", lastSeq: 2, last: { kind: "from_later", at: 2000, text: "?" }, members: [] },
    ]);
  });

  it("reads a member_unavailable line and says who got nothing, in both languages", async () => {
    const api = answering({ lines: [unavailable], older: false, newer: false });
    const [line] = (await api.lines("c")).lines;
    expect(line).toEqual(unavailable);
    if (line === undefined) return;
    expect(eventText("zh", line)).toBe("a, b 已不在空间，未送达");
    expect(eventText("en", line)).toBe("Not delivered: a, b no longer in this space");
  });

  it("reads a handoff row and a reply that names its handoff", async () => {
    const handoff = { id: "h", origSeq: 1, callerSeq: 1, target: "a", phase: "member", state: "queued" };
    const lines = [
      { seq: 5, at: 5000, kind: "handoff", text: "a", missing: 0, handoff },
      { ...said, seq: 6, handoff: { id: "h", origSeq: 1, phase: "return" } },
    ];
    await expect(answering({ lines, older: false, newer: false }).lines("c")).resolves.toMatchObject({ lines });
  });
});
