// A bot's way into a space (evo-a1): the `?to=` preselection in the hash, the chip it puts in the draft,
// who the recipient line names, a bot's duty line in the picker, the `not_member` refusal and the join.
import { describe, expect, it } from "vitest";
import { createChatApi, NotMember, RouteError } from "../src/api";
import { entriesOf, joinSpace, knownOf, saveBot } from "../src/botSave";
import { convOfHash, detailsOf, hashFor, openRoomOf, preselectedBotOfHash, withoutPreselected } from "../src/route";
import { addressed, dutyLine, invalidPicks, pickerAgents, withPicked } from "../src/rows";

const conv = "thread:法语学习";
const room = hashFor(conv);

describe("?to= in a room's hash", () => {
  it("names the bot, Chinese names included, and never changes the room", () => {
    const hash = hashFor(conv, false, "小助手 & co?");
    expect(hash).toBe(`${room}?to=%E5%B0%8F%E5%8A%A9%E6%89%8B%20%26%20co%3F`);
    expect(preselectedBotOfHash(hash)).toBe("小助手 & co?");
    expect(convOfHash(hash)).toBe(conv);
    expect(openRoomOf(hash, [{ conv }])).toBe(conv);
    expect(detailsOf(hash)).toBe(false);
  });

  it("sits beside ?details in either order, and dropping it keeps the rest", () => {
    for (const hash of [`${room}?to=a&details`, `${room}?details&to=a`, hashFor(conv, true, "a")]) {
      expect([convOfHash(hash), preselectedBotOfHash(hash), detailsOf(hash)]).toEqual([conv, "a", true]);
      expect(withoutPreselected(hash)).toBe(`${room}?details`);
    }
    expect(withoutPreselected(`${room}?to=a`)).toBe(room);
    expect(withoutPreselected(room)).toBe(room);
  });

  it("preselects no one with no room, an empty value or a malformed escape", () => {
    for (const hash of [room, "#/?to=a", "?to=a", `${room}?to=`, `${room}?to=%ZZ`]) {
      expect(preselectedBotOfHash(hash)).toBeNull();
    }
  });
});

describe("the draft's recipients", () => {
  it("puts a preselected bot's chip in front once, keeping what was typed", () => {
    const draft = withPicked("早上好", "小助手");
    expect(addressed(draft, ["小助手"])).toEqual({ to: ["小助手"], text: "@小助手 早上好" });
    expect(withPicked(draft, "小助手")).toBe(draft);
    expect(addressed(withPicked("", "a]b"), ["a]b"]).to).toEqual(["a]b"]);
  });

  it("finds the picks that left the space or were refused, never the butler", () => {
    expect(invalidPicks(["butler", "a", "b"], ["a", "b"], [])).toEqual([]);
    expect(invalidPicks(["butler", "a", "b"], ["b"], [])).toEqual(["a"]);
    expect(invalidPicks(["a", "b"], ["a", "b"], ["b"])).toEqual(["b"]);
    expect(invalidPicks(["a"], [], [])).toEqual(["a"]);
  });
});

describe("a bot's duty line", () => {
  it("is the first non-empty line, trimmed and cut at 80 code points", () => {
    expect(dutyLine("\n  \n  管家账  \n第二行")).toBe("管家账");
    expect(dutyLine("")).toBe("");
    expect([...dutyLine("😀".repeat(100))]).toHaveLength(80);
  });

  it("is each bot's description in the picker, and nothing for the butler", () => {
    const agents = pickerAgents(["a", "gone"], "en", [{ name: "a", text: "Keeps the books\nmore" }]);
    expect(agents.map((agent) => agent.description)).toEqual(["", "Keeps the books", ""]);
  });
});

const answering = (response: () => Response) => {
  const inits: (RequestInit | undefined)[] = [];
  const api = createChatApi({
    fetch: async (_url, init) => {
      inits.push(init);
      return response();
    },
    token: () => "tok",
  });
  return { api, inits };
};

describe("a send refused as not_member", () => {
  it("asks for JSON and rejects with the names", async () => {
    const body = { code: "not_member", names: ["a"], message: 'to names "a"' };
    const { api, inits } = answering(() => Response.json(body, { status: 400 }));
    const error = await api.send("c1", "hi", ["a"]).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(NotMember);
    expect(error).toMatchObject({ names: ["a"], message: 'to names "a"' });
    expect(inits[0]?.headers).toEqual({ "content-type": "application/json", accept: "application/json" });
  });

  it.each([
    'to names "a", which is neither butler nor a member of this thread',
    '{"code":"not_member","names":"a","message":"x"}',
    '{"code":"other","names":["a"],"message":"x"}',
    "null",
  ])("keeps any other 400 body as the route's reason: %s", async (body) => {
    const { api } = answering(() => new Response(body, { status: 400 }));
    const error = await api.send("c1", "hi", ["a"]).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(RouteError);
    expect(error).toMatchObject({ message: body, status: 400 });
  });
});

describe("joining a space (S19)", () => {
  it("adds the bot to the members of the version just read", async () => {
    const writes: unknown[] = [];
    await joinSpace(
      {
        listBots: async () => ({
          bots: [],
          spaces: [{ conv: "c1", name: "One", members: ["b"], version: "v2" }],
          models: [],
          thinking: [],
        }),
        setMembers: async (...args) => {
          writes.push(args);
          return "v3";
        },
      },
      "c1",
      "a",
    );
    expect(writes).toEqual([["c1", ["b", "a"], "v2"]]);
  });
});

describe("the entries after a save (B16)", () => {
  it("are the spaces the new bot was just written into", async () => {
    const list = {
      bots: [],
      spaces: [
        { conv: "c1", name: "One", members: [], version: "v1" },
        { conv: "c2", name: "Two", members: ["b"], version: "v1" },
      ],
      models: [],
      thinking: [],
    };
    const api = { createBot: async () => "v1", updateBot: async () => "v2", setMembers: async () => "v2" };
    const choice = { name: " a ", model: "", thinking: "", text: "t", spaces: ["c2"] };
    const result = await saveBot(api, knownOf(undefined, list), choice);
    expect(entriesOf(result.known).map((space) => space.conv)).toEqual(["c2"]);
    expect(result.known.bot?.name).toBe("a");
  });
});
