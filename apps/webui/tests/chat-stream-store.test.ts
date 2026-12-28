// Verifies SSE stream reconnection with newest seq, StrictMode close cleanup, race safety and store transitions.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatApi } from "../src/api";
import { createChatLoader, createChatStore } from "../src/chatStore";
import type { EventSourceLike } from "../src/roomStream";
import { openRoomStream } from "../src/roomStream";

/** The bots, library and provider calls (k-botform-1, k-webui-7, k-provform-1), which these tests do not make. */
const BOTS_UNUSED: Pick<
  ChatApi,
  | "listBots"
  | "createBot"
  | "updateBot"
  | "deleteBot"
  | "setMembers"
  | "setSpaceModel"
  | "setMainModel"
  | "listRoutines"
  | "listMemory"
  | "readMemoryFile"
  | "listSkills"
  | "readSkill"
  | "listProviders"
  | "addProvider"
  | "changeProvider"
  | "removeProvider"
  | "testProvider"
> = {
  listBots: async () => ({ bots: [], spaces: [], models: [], thinking: [] }),
  createBot: async () => "",
  updateBot: async () => "",
  deleteBot: async () => [],
  setMembers: async () => "",
  setSpaceModel: async () => "",
  setMainModel: async () => "same" as const,
  listRoutines: async () => ({ timeZone: "UTC", routines: [] }),
  listMemory: async () => ({ core: [], notes: [] }),
  readMemoryFile: async () => null,
  listSkills: async () => [],
  readSkill: async () => null,
  listProviders: async () => ({ version: "", keysPage: false, providers: [] }),
  addProvider: async () => ({ version: "", keyDropped: false }),
  changeProvider: async () => ({ version: "", keyDropped: false }),
  removeProvider: async () => ({ version: "", keyDropped: false }),
  testProvider: async () => ({ ok: false, status: 0, models: [] }),
};

class FakeEventSource implements EventSourceLike {
  readonly url: string;
  closed = false;
  private listeners = new Map<string, Set<(event: { data?: unknown }) => void>>();

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }

  emit(type: string, data: string): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener({ data });
    }
  }

  close(): void {
    this.closed = true;
  }
}

describe("chat/roomStream and chatStore", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reconnects SSE after 2 s with newest seq, expires partial 3 s after idle and cleans up on close", () => {
    const store = createChatStore();
    const created: FakeEventSource[] = [];
    const onIdle = vi.fn();

    const close = openRoomStream(
      {
        store,
        token: () => "tok",
        createSource: (url) => {
          const es = new FakeEventSource(url);
          created.push(es);
          return es;
        },
        setTimer: (run, ms) => setTimeout(run, ms),
        clearTimer: (timer) => clearTimeout(timer),
        onIdle,
        onAttention: () => {},
      },
      "room-1",
    );

    expect(created).toHaveLength(1);
    expect(created[0].url).toBe("/api/conversations/stream?conv=room-1&after=0&token=tok");

    created[0].emit("line", JSON.stringify({ seq: 14, at: 100, kind: "owner_said", text: "hi", missing: 0 }));
    created[0].emit("line", JSON.stringify({ seq: 14, at: 100, kind: "owner_said", text: "hi", missing: 0 }));
    expect(store.getState().rooms["room-1"]?.lines).toHaveLength(1);
    expect(store.getState().rooms["room-1"]?.lines.map((l) => l.seq)).toEqual([14]);

    created[0].emit("error", "");
    expect(created[0].closed).toBe(true);
    expect(created).toHaveLength(1);

    vi.advanceTimersByTime(1999);
    expect(created).toHaveLength(1);

    vi.advanceTimersByTime(1);
    expect(created).toHaveLength(2);
    expect(created[1].url).toBe("/api/conversations/stream?conv=room-1&after=14&token=tok");

    created[1].emit("partial", JSON.stringify({ text: "working draft" }));
    expect(store.getState().rooms["room-1"]?.partial).toBe("working draft");

    created[1].emit("idle", JSON.stringify({ failed: true }));
    expect(onIdle).toHaveBeenCalledTimes(1);
    expect(store.getState().rooms["room-1"]?.failed).toBe(true);
    expect(store.getState().rooms["room-1"]?.partial).toBe("working draft");

    vi.advanceTimersByTime(3000);
    expect(store.getState().rooms["room-1"]?.partial).toBeNull();

    close();
    expect(created[1].closed).toBe(true);
    vi.advanceTimersByTime(5000);
    expect(created).toHaveLength(2);
  });

  it("deduplicates lines, preserves last good data on errors and ignores stale overtaken reads", async () => {
    let failThreads = false;
    const api: ChatApi = {
      async list() {
        if (failThreads) throw new Error("offline");
        return [{ conv: "c1", name: "Main", lastSeq: 5, last: null, members: [] }];
      },
      async lines(_conv, pos = {}) {
        if (pos.before === 5) {
          return {
            lines: [
              { seq: 2, at: 20, kind: "owner_said", text: "two", missing: 0 },
              { seq: 5, at: 50, kind: "agent_said", text: "five", missing: 0 },
            ],
            older: false,
            newer: true,
          };
        }
        return {
          lines: [{ seq: 5, at: 50, kind: "agent_said", text: "five", missing: 0 }],
          older: true,
          newer: false,
        };
      },
      async attention() {
        return { requests: [], tasks: [] };
      },
      async send() {
        return 6;
      },
      async stop() {},
      async approve() {
        return "applied";
      },
      async upload() {
        return { kind: "file", line: "", name: "", bytes: 0 };
      },
      async createSpace() {
        return "";
      },
      ...BOTS_UNUSED,
      fileUrl() {
        return "";
      },
    };

    const store = createChatStore();
    const loader = createChatLoader(store, api);

    await loader.refreshThreads();
    expect(await loader.openRoom("c1")).toBe(true);
    await loader.loadOlder("c1");

    expect(store.getState().rooms.c1.lines.map((l) => l.seq)).toEqual([2, 5]);
    expect(store.getState().rooms.c1.older).toBe(false);

    failThreads = true;
    await loader.refreshThreads();
    expect(store.getState().threadsError).toBe("offline");
    expect(store.getState().threads).toHaveLength(1);

    // Open stream so 202 sets running=true.
    store.getState().streamOpened("c1");
    await loader.send("c1", "hello");
    expect(store.getState().rooms.c1.running).toBe(true);
    expect(store.getState().rooms.c1.sentSeq).toBe(6);

    // Older agent_said (seq <= sentSeq) must not clear the current turn's partial; newer (seq > sentSeq) clears it and stops running.
    store.getState().setPartial("c1", "replying...");
    store.getState().addLine("c1", { seq: 6, at: 60, kind: "agent_said", text: "earlier", missing: 0 });
    expect(store.getState().rooms.c1.partial).toBe("replying...");
    expect(store.getState().rooms.c1.running).toBe(true);
    store.getState().addLine("c1", { seq: 7, at: 70, kind: "agent_said", text: "answer", missing: 0 });
    expect(store.getState().rooms.c1.partial).toBeNull();
    expect(store.getState().rooms.c1.running).toBe(false);
  });

  it("recovers cleanly from lost idle across room switch and clears partial/running on stream close or pageRead", async () => {
    const store = createChatStore();
    const sources: FakeEventSource[] = [];
    const open = (conv: string) =>
      openRoomStream(
        {
          store,
          token: () => "tok",
          createSource: (url) => {
            const es = new FakeEventSource(url);
            sources.push(es);
            return es;
          },
          setTimer: (run, ms) => setTimeout(run, ms),
          clearTimer: (timer) => clearTimeout(timer),
          onIdle: () => {},
          onAttention: () => {},
        },
        conv,
      );

    // 1. Send on open stream, receive partial, then close stream (room change) before idle arrives.
    const closeFirst = open("room-a");
    const idles = store.getState().beginSend("room-a");
    store.getState().sent("room-a", 10, idles);
    expect(store.getState().rooms["room-a"].running).toBe(true);

    sources[0].emit("partial", JSON.stringify({ text: "thinking..." }));
    expect(store.getState().rooms["room-a"].partial).toBe("thinking...");

    closeFirst();
    expect(store.getState().rooms["room-a"].running).toBe(false);
    expect(store.getState().rooms["room-a"].partial).toBeNull();

    // 2. Reopen room: stays idle until a partial arrives on the new stream, which restores running.
    const closeSecond = open("room-a");
    expect(store.getState().rooms["room-a"].running).toBe(false);
    sources[1].emit("partial", JSON.stringify({ text: "still going" }));
    expect(store.getState().rooms["room-a"].running).toBe(true);
    expect(store.getState().rooms["room-a"].partial).toBe("still going");

    // 3. Newest pageRead carrying agent_said (seq > sentSeq) clears partial and running.
    store.getState().pageRead(
      "room-a",
      {
        lines: [{ seq: 11, at: 200, kind: "agent_said", text: "done", missing: 0 }],
        older: false,
        newer: false,
      },
      "newest",
    );
    expect(store.getState().rooms["room-a"].running).toBe(false);
    expect(store.getState().rooms["room-a"].partial).toBeNull();

    // 4. Stream close after 202 clears running, and a late 202 when stream is closed never sets running=true.
    const lateIdles = store.getState().beginSend("room-a");
    closeSecond();
    store.getState().sent("room-a", 12, lateIdles);
    expect(store.getState().rooms["room-a"].running).toBe(false);

    // 5. Older pageRead carrying agent_said (seq > sentSeq) also clears partial and running.
    store.getState().streamOpened("room-a");
    store.getState().sent("room-a", 12, store.getState().beginSend("room-a"));
    store.getState().setPartial("room-a", "draft");
    store.getState().pageRead(
      "room-a",
      {
        lines: [{ seq: 13, at: 300, kind: "agent_said", text: "older read reply", missing: 0 }],
        older: false,
        newer: true,
      },
      "older",
    );
    expect(store.getState().rooms["room-a"].running).toBe(false);
    expect(store.getState().rooms["room-a"].partial).toBeNull();
  });

  it("appends refreshLatest without dropping previously loaded older history", async () => {
    const api: ChatApi = {
      async list() {
        return [{ conv: "c1", name: "Main", lastSeq: 12, last: null, members: [] }];
      },
      async lines(_conv, pos = {}) {
        if (pos.before === 5) {
          return {
            lines: [{ seq: 2, at: 20, kind: "owner_said", text: "old", missing: 0 }],
            older: false,
            newer: true,
          };
        }
        if (pos.after === 10) {
          return {
            lines: [{ seq: 12, at: 120, kind: "agent_said", text: "new", missing: 0 }],
            older: true,
            newer: false,
          };
        }
        return {
          lines: [
            { seq: 5, at: 50, kind: "owner_said", text: "mid", missing: 0 },
            { seq: 10, at: 100, kind: "agent_said", text: "ten", missing: 0 },
          ],
          older: true,
          newer: false,
        };
      },
      async attention() {
        return { requests: [], tasks: [] };
      },
      async send() {
        return 13;
      },
      async stop() {},
      async approve() {
        return "applied";
      },
      async upload() {
        return { kind: "file", line: "", name: "", bytes: 0 };
      },
      async createSpace() {
        return "";
      },
      ...BOTS_UNUSED,
      fileUrl() {
        return "";
      },
    };

    const store = createChatStore();
    const loader = createChatLoader(store, api);
    await loader.openRoom("c1");
    await loader.loadOlder("c1");
    expect(store.getState().rooms.c1.older).toBe(false);
    await loader.refreshLatest("c1");
    expect(store.getState().rooms.c1.lines.map((l) => l.seq)).toEqual([2, 5, 10, 12]);
    expect(store.getState().rooms.c1.older).toBe(false);
  });
});
