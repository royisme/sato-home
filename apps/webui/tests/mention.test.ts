// Verifies the send's `to` (including @everyone), the picker's agents, line authors, and the store across several speakers.
import { describe, expect, it } from "vitest";
import type { ChatLine, LinesPage } from "../src/api";
import { createChatApi } from "../src/api";
import { createChatStore } from "../src/chatStore";
import { openRoomStream } from "../src/roomStream";
import { addressed, answeredAfter, authorShown, memberProfile, pickerAgents, timeMarked } from "../src/rows";

const said = (seq: number, speaker?: string): ChatLine => ({
  seq,
  at: seq * 1000,
  kind: "agent_said",
  text: `line ${seq}`,
  missing: 0,
  ...(speaker === undefined ? {} : { speaker }),
});

const page = (lines: ChatLine[]): LinesPage => ({ lines, older: false, newer: false });

describe("send with to", () => {
  it("adds `to` to the body only when it is not empty", async () => {
    const bodies: unknown[] = [];
    const api = createChatApi({
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return Response.json({ seq: 3 }, { status: 202 });
      },
      token: () => "tok",
    });
    await api.send("thread:家里设备", "hi");
    await api.send("thread:家里设备", "hi", []);
    await api.send("thread:家里设备", "@a hi", ["a", "butler"]);
    expect(bodies).toEqual([
      { conv: "thread:家里设备", text: "hi" },
      { conv: "thread:家里设备", text: "hi" },
      { conv: "thread:家里设备", text: "@a hi", to: ["a", "butler"] },
    ]);
  });

  it("reads `members` (empty when absent) and a line's `speaker`", async () => {
    const api = createChatApi({
      fetch: async (url) =>
        url.startsWith("/api/conversations?")
          ? Response.json({
              conversations: [
                { conv: "c1", name: "One", lastSeq: 0, last: null, members: ["a", "b"] },
                { conv: "c2", name: "Two", lastSeq: 0, last: null },
              ],
            })
          : Response.json(page([said(4, "a")])),
      token: () => "tok",
    });
    expect((await api.list()).map((thread) => thread.members)).toEqual([["a", "b"], []]);
    expect((await api.lines("c1")).lines[0]?.speaker).toBe("a");
  });
});

describe("a draft's picks", () => {
  it("names each picked identity once in order and writes each pick as @<name>", () => {
    const draft = "@[管家](agent:butler) and @[a](agent:bot:a) please, @[管家](agent:butler) first";
    expect(addressed(draft, ["a", "b"])).toEqual({ to: ["butler", "a"], text: "@管家 and @a please, @管家 first" });
  });

  it("reads a token whose name needed the URI-encoded form", () => {
    const draft = "@[a%5Db](agent+uri:bot%3Aa%5Db) hi";
    expect(addressed(draft, ["a]b"])).toEqual({ to: ["a]b"], text: "@a]b hi" });
  });

  it("sends no `to` and the text unchanged for a draft with no pick", () => {
    const text = "just words @someone";
    expect(addressed(text, ["a", "b"])).toEqual({ to: [], text });
  });

  it("caps agent picks at 9 before adding everyone", () => {
    const draft = Array.from({ length: 10 }, (_, n) => `@[b${n}](agent:bot:b${n})`).join(" ");
    const picks = ["b0", "b1", "b2", "b3", "b4", "b5", "b6", "b7", "b8"];
    expect(addressed(draft, ["a"]).to).toEqual(picks);
    expect(addressed(`${draft} @everyone`, ["a"]).to).toEqual([...picks, "butler", "a"]);
  });

  it.each(["@everyone 早", "早 @Everyone"])("expands %s without rewriting it", (text) => {
    expect(addressed(text, ["a", "b"])).toEqual({ to: ["butler", "a", "b"], text });
  });

  it("keeps agent picks first and drops duplicate members", () => {
    expect(addressed("@[a](agent:bot:a) @everyone", ["a", "b"])).toEqual({
      to: ["a", "butler", "b"],
      text: "@a @everyone",
    });
  });

  it.each([
    "x" + "@everyone.com",
    "@everyones",
    "早@everyone",
    "2@everyone",
    "_@everyone",
    ".@everyone",
    "@@everyone",
    "@everyone早",
    "@everyone2",
    "@everyone_",
    "@everyone's",
    "@everyone’s",
    "@everyone-else",
    "@[@everyone](quote:ref)",
  ])("does not expand %s", (text) => {
    expect(addressed(text, ["a", "b"])).toEqual({ to: [], text });
  });

  it("does not expand an agent token displayed as @everyone", () => {
    expect(addressed("@[everyone](agent:bot:everyone)", ["everyone", "a"])).toEqual({
      to: ["everyone"],
      text: "@everyone",
    });
  });

  it("leaves @everyone as plain text with no members", () => {
    expect(addressed("@everyone 早", [])).toEqual({ to: [], text: "@everyone 早" });
  });

  it.each([8, 9])("includes the butler and all %i members even beyond the cap", (count) => {
    const members = Array.from({ length: count }, (_, n) => `b${n}`);
    expect(addressed("@everyone", members).to).toEqual(["butler", ...members]);
  });
});

describe("profiles and authors", () => {
  it("gives the butler and a bot one profile shape", () => {
    expect(memberProfile("butler", "zh")).toMatchObject({ id: "butler", name: "管家", avatarSeed: "butler" });
    expect(memberProfile("butler", "en").name).toBe("Butler");
    expect(memberProfile("a", "en")).toMatchObject({ id: "bot:a", name: "a", avatarSeed: "bot:a" });
  });

  it("offers no one in a space with no members, else the butler then the members", () => {
    expect(pickerAgents([], "en")).toEqual([]);
    expect(pickerAgents(["a", "b"], "en").map((agent) => agent.id)).toEqual(["butler", "bot:a", "bot:b"]);
  });

  it("shows the author of the first line", () => {
    expect(authorShown("butler", undefined)).toBe(true);
  });

  it("shows a after butler, and two lines of a once", () => {
    const lines = [said(1, "butler"), said(2, "a"), said(3, "a")];
    const shown = lines.map((line, index) => authorShown(line.speaker ?? "butler", lines[index - 1]));
    expect(shown).toEqual([true, true, false]);
    expect(authorShown("butler", said(1))).toBe(false);
  });
});

describe("what stands between the lines (k-webui-chat-1)", () => {
  const hour = 60 * 60 * 1000;

  it("puts the hour over the first line and after a pause of an hour", () => {
    expect(timeMarked(0, undefined)).toBe(true);
    expect(timeMarked(1000 + hour - 1, said(1))).toBe(false);
    expect(timeMarked(1000 + hour, said(1))).toBe(true);
  });

  it("keeps an answered approval after the last line before the answer, in its own room only", () => {
    const request = { id: "r", task: "t", conv: "room", kind: "command", summary: "ls", revision: 1, digest: "d" };
    const answered = [{ request: { ...request, deadlineAt: 0, at: 0 }, decision: "allow" as const, at: 2500 }];
    const lines = [said(1), said(2), said(3)];
    const shown = (conv: string) =>
      lines.map((line, index) => answeredAfter(answered, conv, line, lines[index + 1]).length);
    expect(shown("room")).toEqual([0, 1, 0]);
    expect(shown("other")).toEqual([0, 0, 0]);
  });
});

describe("the store across several speakers", () => {
  /** A room after a 202 for seq 10 with `to`, its stream open. */
  const sentRoom = (to: string[]) => {
    const store = createChatStore();
    store.getState().streamOpened("r");
    const idles = store.getState().beginSend("r", to);
    store.getState().sent("r", 10, idles);
    return store;
  };
  const room = (store: ReturnType<typeof createChatStore>) => store.getState().rooms.r;

  it("keeps the turn running through each speaker but the last, with one idle at the end", () => {
    const store = sentRoom(["a", "b"]);
    expect(room(store)?.running).toBe(true);
    store.getState().setPartial("r", "from a", "a");
    expect(room(store)?.partialSpeaker).toBe("a");
    store.getState().addLine("r", said(11, "a"));
    expect(room(store)).toMatchObject({ partial: null, running: true });
    store.getState().setPartial("r", "from b", "b");
    expect(room(store)).toMatchObject({ partial: "from b", partialSpeaker: "b", running: true });
    store.getState().addLine("r", said(12, "b"));
    expect(room(store)).toMatchObject({ partial: null, running: false });
    store.getState().idle("r", false);
    expect(room(store)?.running).toBe(false);
  });

  it("runs again on the next speaker's partial when an idle comes after each one", () => {
    const store = sentRoom(["a", "b"]);
    store.getState().setPartial("r", "from a", "a");
    store.getState().idle("r", false);
    store.getState().addLine("r", said(11, "a"));
    expect(room(store)).toMatchObject({ partial: null, running: false });
    store.getState().setPartial("r", "from b", "b");
    expect(room(store)).toMatchObject({ partial: "from b", running: true });
    store.getState().idle("r", false);
    store.getState().addLine("r", said(12, "b"));
    expect(room(store)).toMatchObject({ partial: null, running: false });
  });

  it("leaves the next speaker's partial when the line before it arrives late", () => {
    const store = sentRoom(["a", "b"]);
    store.getState().setPartial("r", "from b", "b");
    store.getState().pageRead("r", page([said(11, "a")]), "newer");
    expect(room(store)).toMatchObject({ partial: "from b", running: true });
  });

  it("ends the turn on any reply when the send picked one identity or none", () => {
    for (const to of [[], ["a"]]) {
      const store = sentRoom(to);
      store.getState().setPartial("r", "x");
      store.getState().addLine("r", said(11));
      expect(room(store)).toMatchObject({ partial: null, running: false });
    }
  });

  it("takes a partial event's speaker from the stream, `butler` when it names none", () => {
    const store = createChatStore();
    const partials: ((event: { data?: unknown }) => void)[] = [];
    const close = openRoomStream(
      {
        store,
        token: () => "tok",
        createSource: () => ({
          addEventListener: (type, listener) => {
            if (type === "partial") partials.push(listener);
          },
          close: () => undefined,
        }),
        setTimer: (run, ms) => setTimeout(run, ms),
        clearTimer: (timer) => clearTimeout(timer),
        onIdle: () => undefined,
        onAttention: () => undefined,
      },
      "r",
    );
    partials[0]?.({ data: JSON.stringify({ speaker: "b", text: "so far" }) });
    expect(room(store)).toMatchObject({ partial: "so far", partialSpeaker: "b" });
    partials[0]?.({ data: JSON.stringify({ text: "more" }) });
    expect(room(store)?.partialSpeaker).toBe("butler");
    close();
  });

  it("ends the turn at the stream's close", () => {
    const store = sentRoom(["a", "b"]);
    store.getState().setPartial("r", "from a", "a");
    store.getState().streamClosed("r");
    expect(room(store)).toMatchObject({ partial: null, running: false });
  });
});
