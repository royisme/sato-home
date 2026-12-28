// Purpose: proves the room ledger's races (k-webuiledger-1) as pure rules: a snapshot from an older entry
// writes nothing, a snapshot asked before a live line keeps it, the page's send is claimed by its key from
// either path, an idle with reason reset does no turn-end work, and a replayed stream frame changes nothing.
import { describe, expect, it } from "vitest";
import type { ChatLine } from "./api";
import { createChatStore } from "./chatStore";
import {
  claimPending,
  decideSnapshotApplication,
  idleOutcome,
  type LedgerRoom,
  mergeLines,
  type PendingSend,
  rowKey,
  shownLines,
} from "./roomLedger";

const line = (seq: number, extra: Partial<ChatLine> = {}): ChatLine => ({
  seq,
  at: seq * 1000,
  kind: "agent_said",
  text: `line ${seq}`,
  missing: 0,
  ...extra,
});
const page = (lines: ChatLine[]) => ({ lines, older: false, newer: false });
const room = (over: Partial<LedgerRoom> = {}): LedgerRoom => ({
  lines: [],
  entry: 1,
  liveAt: {},
  pending: [],
  ...over,
});

describe("decideSnapshotApplication", () => {
  it("1. drops a snapshot asked under an older entry of the room", () => {
    const held = room({ lines: [line(1)], entry: 3 });
    expect(decideSnapshotApplication(held, [line(1), line(2)], { fence: 2, tick: 0 })).toEqual({ apply: false });
  });

  it("2. keeps a line that came live after the snapshot was asked, and drops held lines it never saw live", () => {
    const held = room({ lines: [line(4), line(5), line(9)], liveAt: { 9: 7, 5: 2 } });
    const decided = decideSnapshotApplication(held, [line(3), line(4)], { fence: 1, tick: 5 });
    expect(decided).toEqual({ apply: true, lines: [line(3), line(4), line(9)] });
  });

  it("2. a snapshot asked after the live write is the truth: the line absent from it goes", () => {
    const held = room({ lines: [line(9)], liveAt: { 9: 3 } });
    expect(decideSnapshotApplication(held, [line(8)], { fence: 1, tick: 4 })).toEqual({
      apply: true,
      lines: [line(8)],
    });
  });
});

describe("the page's own send", () => {
  const send: PendingSend = { sendKey: "send-a", text: "hi", at: 1 };
  const said = line(12, { kind: "owner_said", text: "hi", clientMsgId: "send-a" });

  it("3. is claimed by a line with its key and keeps the same row key", () => {
    const before = shownLines(room({ pending: [send] }));
    expect(before.map(rowKey)).toEqual(["send-a"]);
    expect(claimPending([send], [line(11), said])).toEqual([]);
    expect(claimPending([send], [line(11)])).toEqual([send]);
    expect(shownLines(room({ lines: [said] })).map(rowKey)).toEqual(["send-a"]);
    expect(rowKey(line(11))).toBe(11);
  });

  it("3. shows once when its line arrives by the stream and again in a snapshot, in either order", () => {
    for (const order of [
      ["live", "snapshot"],
      ["snapshot", "live"],
    ] as const) {
      const store = createChatStore();
      store.getState().beginSend("r", [], send);
      const ticket = store.getState().enter("r");
      for (const path of order) {
        if (path === "live") store.getState().addLine("r", said);
        else store.getState().pageRead("r", page([line(11), said]), "newest", ticket);
      }
      const shown = shownLines(store.getState().rooms.r);
      expect(shown.filter((row) => row.clientMsgId === "send-a")).toHaveLength(1);
      expect(store.getState().rooms.r.pending).toEqual([]);
    }
  });

  it("3. a refused send leaves no row", () => {
    const store = createChatStore();
    store.getState().beginSend("r", [], send);
    store.getState().dropSend("r", "send-a");
    expect(shownLines(store.getState().rooms.r)).toEqual([]);
  });
});

describe("idleOutcome", () => {
  it("4. reset does no turn-end work; completed, aborted and failed do", () => {
    expect(idleOutcome({ reason: "reset" })).toEqual({ complete: false, failed: false });
    expect(idleOutcome({ reason: "completed" })).toEqual({ complete: true, failed: false });
    expect(idleOutcome({ reason: "aborted" })).toEqual({ complete: true, failed: false });
    expect(idleOutcome({ failed: true, reason: "failed" })).toEqual({ complete: true, failed: true });
  });

  it("4. reads an older gateway's frames: {} ends, failed: true fails, and a non-frame is undefined", () => {
    expect(idleOutcome({})).toEqual({ complete: true, failed: false });
    expect(idleOutcome({ failed: true })).toEqual({ complete: true, failed: true });
    expect(idleOutcome(undefined)).toBeUndefined();
    expect(idleOutcome("idle")).toBeUndefined();
  });
});

describe("reconnect after=<seq>", () => {
  it("5. a replayed frame is merged once, in seq order", () => {
    const once = mergeLines([line(1), line(2)], [line(3)]);
    expect(mergeLines(once, [line(2), line(3)])).toEqual(once);
    const store = createChatStore();
    for (const seq of [1, 2, 3, 2, 3]) store.getState().addLine("r", line(seq));
    expect(store.getState().rooms.r.lines.map((row) => row.seq)).toEqual([1, 2, 3]);
  });
});

describe("the chat store over the ledger", () => {
  it("1+2. a room entered again drops the older read, and a live line outlives a snapshot asked before it", () => {
    const store = createChatStore();
    const first = store.getState().enter("r");
    const second = store.getState().enter("r");
    expect(store.getState().pageRead("r", page([line(1)]), "newest", first)).toBe(false);
    store.getState().addLine("r", line(5));
    expect(store.getState().pageRead("r", page([line(1), line(2)]), "newest", second)).toBe(true);
    expect(store.getState().rooms.r.lines.map((row) => row.seq)).toEqual([1, 2, 5]);
  });
});
