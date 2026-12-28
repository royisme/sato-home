// Verifies the page notifies only while the tab is hidden and permission is granted, and only for news: the open
// room's reply ending, another space's newer non-owner line, an unseen waiting item; never for what the first reads
// held, for a repeat, or for anything that happened while the tab was visible (k-webui-6, acceptance 6 and 11).
import { describe, expect, it } from "vitest";
import type { AskingRequest, Attention, ThreadSummary } from "../src/api";
import { createChatStore } from "../src/chatStore";
import { createNotifier, type Notice, type NotifyState, offerShown, openFromNotice } from "../src/notify";

const thread = (conv: string, lastSeq: number, kind: "agent_said" | "owner_said" = "agent_said"): ThreadSummary => ({
  conv,
  name: conv.replace("thread:", ""),
  lastSeq,
  last: { kind, at: 1, text: "x" },
  members: [],
});

const request = (id: string, conv: string | null): AskingRequest => ({
  id,
  task: "t",
  conv,
  kind: "command",
  summary: "s",
  revision: 1,
  digest: "d",
  deadlineAt: 2,
  at: 1,
});

const attention = (...requests: AskingRequest[]): Attention => ({ requests, tasks: [] });

const EMPTY: NotifyState = { threads: null, attention: null, rooms: {} };

/** A notifier whose permission, visibility and open room the test sets, with the notices it showed. */
function setup(open: string | null = "thread:a") {
  const shown: Notice[] = [];
  const env: { permission: NotificationPermission | "unsupported"; hidden: boolean; open: string | null } = {
    permission: "granted",
    hidden: true,
    open,
  };
  const notifier = createNotifier({
    locale: "en",
    permission: () => env.permission,
    hidden: () => env.hidden,
    openConv: () => env.open,
    show: (notice) => shown.push(notice),
  });
  let state = EMPTY;
  const step = (next: Partial<NotifyState>) => {
    const after = { ...state, ...next };
    notifier.update(after, state);
    state = after;
  };
  return { shown, env, step };
}

describe("notify", () => {
  it("shows nothing for what the first reads hold", () => {
    const { shown, step } = setup();
    step({ threads: [thread("thread:a", 3), thread("thread:b", 5)] });
    step({ attention: attention(request("r1", "thread:b")) });
    expect(shown).toEqual([]);
  });

  it("tells the open room's reply finished on its running edge, once, and not again as a new message", () => {
    const { shown, step } = setup();
    step({ threads: [thread("thread:a", 3)], rooms: { "thread:a": { running: true, streamOpen: true } } });
    step({ rooms: { "thread:a": { running: false, streamOpen: true } } });
    step({ rooms: { "thread:a": { running: false, streamOpen: true } } });
    step({ threads: [thread("thread:a", 4)] });
    expect(shown.map((notice) => [notice.text, notice.conv])).toEqual([["a: reply finished", "thread:a"]]);
  });

  it("tells another space's grown line when it is not the owner's, once per growth", () => {
    const { shown, step } = setup();
    step({ threads: [thread("thread:a", 3), thread("thread:b", 5), thread("thread:c", 2)] });
    step({ threads: [thread("thread:a", 4), thread("thread:b", 6), thread("thread:c", 3, "owner_said")] });
    step({ threads: [thread("thread:a", 4), thread("thread:b", 6), thread("thread:c", 3, "owner_said")] });
    expect(shown.map((notice) => [notice.text, notice.conv])).toEqual([["b: new message", "thread:b"]]);
  });

  it("tells a waiting item it has not seen before, once, with its space", () => {
    const { shown, step } = setup();
    step({ threads: [thread("thread:b", 5)] });
    step({ attention: attention(request("r1", "thread:b")) });
    step({ attention: attention(request("r1", "thread:b"), request("r2", "thread:b")) });
    step({ attention: attention(request("r2", "thread:b")) });
    step({ attention: attention(request("r1", "thread:b"), request("r2", "thread:b")) });
    expect(shown.map((notice) => [notice.text, notice.conv])).toEqual([["b: needs you", "thread:b"]]);
  });

  it("shows nothing while the tab is visible, and that news does not fire once it hides", () => {
    const { shown, env, step } = setup();
    step({ threads: [thread("thread:b", 5)], attention: attention() });
    env.hidden = false;
    step({ threads: [thread("thread:b", 6)], attention: attention(request("r1", "thread:b")) });
    env.hidden = true;
    step({ threads: [thread("thread:b", 6)], attention: attention(request("r1", "thread:b")) });
    expect(shown).toEqual([]);
  });

  it("through the store, tells a reply that ended by idle or by its line, never a dropped stream", () => {
    const store = createChatStore();
    const shown: Notice[] = [];
    const notifier = createNotifier({
      locale: "en",
      permission: () => "granted",
      hidden: () => true,
      openConv: () => "thread:a",
      show: (notice) => shown.push(notice),
    });
    const stop = store.subscribe(notifier.update);
    const room = store.getState();
    room.setThreads([thread("thread:a", 3)]);
    room.streamOpened("thread:a");
    room.setPartial("thread:a", "half a reply");
    room.streamClosed("thread:a");
    expect(shown).toEqual([]);
    room.streamOpened("thread:a");
    room.setPartial("thread:a", "a reply");
    room.idle("thread:a", false);
    room.sent("thread:a", 8, room.beginSend("thread:a"));
    room.addLine("thread:a", { seq: 9, at: 2, kind: "agent_said", text: "done", missing: 0 });
    stop();
    expect(shown.map((notice) => notice.tag)).toEqual(["finished:thread:a", "finished:thread:a"]);
  });

  it("shows nothing without a granted permission", () => {
    const { shown, env, step } = setup();
    env.permission = "default";
    step({ threads: [thread("thread:b", 5)] });
    step({ threads: [thread("thread:b", 6)] });
    expect(shown).toEqual([]);
  });

  it("offers notifications only while the permission is undecided and Not now was not chosen", () => {
    const store = new Map<string, string>();
    const storage = { getItem: (key: string) => store.get(key) ?? null };
    expect(offerShown("default", storage)).toBe(true);
    expect(offerShown("granted", storage)).toBe(false);
    expect(offerShown("denied", storage)).toBe(false);
    expect(offerShown("unsupported", storage)).toBe(false);
    store.set("homeagent.webui.notify.notNow", "1");
    expect(offerShown("default", storage)).toBe(false);
  });

  it("opens a clicked room past Settings and the bot form, which would cover it", () => {
    const calls: string[] = [];
    openFromNotice({
      closeSettings: () => calls.push("settings"),
      closeBotForm: () => calls.push("botForm"),
      openRoom: (conv) => calls.push(`room ${conv}`),
    })("thread:b");
    expect(calls).toEqual(["settings", "botForm", "room thread:b"]);
  });
});
