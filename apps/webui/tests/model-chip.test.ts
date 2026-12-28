// Purpose: the composer's model chip (k-webui-uxfix-1) offers a space "Default (<main>)" plus the models and the
// main conversation the main model, writes the right route, reads the bots again, and turns a `409`, a pending
// switch, an expired token and a refusal into its outcomes.
import { describe, expect, it, vi } from "vitest";
import { type BotsList, RouteError, Stale } from "../src/api";
import { type ModelChipChat, modelChoice, switchModel } from "../src/ModelChip";

const BOTS: BotsList = {
  bots: [],
  spaces: [
    { conv: "thread:id:1", name: "法语", members: [], version: "v1" },
    { conv: "thread:id:2", name: "面试", members: [], model: "b/two", version: "v2" },
  ],
  main: "a/one",
  models: ["a/one", "b/two"],
  thinking: [],
};

/** A chip's chat over `bots` with spied routes. */
function chatWith(api: ModelChipChat["api"], bots: BotsList | null = BOTS) {
  const refreshBots = vi.fn(async () => {});
  return { chat: { locale: "en" as const, state: () => ({ bots }), refreshBots, api }, refreshBots };
}

describe("model choice", () => {
  it("offers a space its default then every model, on its own model or the default", () => {
    expect(modelChoice(BOTS, "thread:id:1", "en")).toEqual({
      current: "",
      options: [
        { value: "", label: "Default (a/one)" },
        { value: "a/one", label: "a/one" },
        { value: "b/two", label: "b/two" },
      ],
    });
    expect(modelChoice(BOTS, "thread:id:2", "zh")?.current).toBe("b/two");
    expect(modelChoice(BOTS, "thread:id:2", "zh")?.options[0]?.label).toBe("默认（a/one）");
  });

  it("offers the main conversation the main model, and shows nothing without a list, models or a known space", () => {
    expect(modelChoice(BOTS, "chat", "en")).toEqual({
      current: "a/one",
      options: [
        { value: "a/one", label: "a/one" },
        { value: "b/two", label: "b/two" },
      ],
    });
    expect(modelChoice(null, "chat", "en")).toBeNull();
    expect(modelChoice({ ...BOTS, models: [] }, "chat", "en")).toBeNull();
    expect(modelChoice(BOTS, "thread:id:9", "en")).toBeNull();
    expect(modelChoice({ ...BOTS, main: undefined }, "chat", "en")).toBeNull();
  });
});

describe("switch model", () => {
  it("writes a space's default as null over the list's version and reads the bots again", async () => {
    const setSpaceModel = vi.fn(async () => "v3");
    const { chat, refreshBots } = chatWith({ setSpaceModel });
    expect(await switchModel(chat, "thread:id:2", "")).toEqual({ kind: "done" });
    expect(setSpaceModel).toHaveBeenCalledExactlyOnceWith("thread:id:2", null, "v2");
    expect(refreshBots).toHaveBeenCalledOnce();
  });

  it("reads the bots again on a 409 and ends stale", async () => {
    const { chat, refreshBots } = chatWith({
      setSpaceModel: async () => {
        throw new Stale("v9");
      },
    });
    expect(await switchModel(chat, "thread:id:1", "b/two")).toEqual({ kind: "stale" });
    expect(refreshBots).toHaveBeenCalledOnce();
  });

  it("switches the main model and says when it waits for the turn in flight", async () => {
    const setMainModel = vi.fn(async () => "pending" as const);
    const { chat, refreshBots } = chatWith({ setMainModel });
    expect(await switchModel(chat, "chat", "b/two")).toEqual({ kind: "pending" });
    expect(setMainModel).toHaveBeenCalledExactlyOnceWith("b/two");
    expect(refreshBots).toHaveBeenCalledOnce();
    const now = chatWith({ setMainModel: async () => "switched" as const });
    expect(await switchModel(now.chat, "chat", "b/two")).toEqual({ kind: "done" });
  });

  it("ends expired on 403 token required and failed with the reason otherwise", async () => {
    const expired = chatWith({
      setMainModel: async () => {
        throw new RouteError("token required", 403);
      },
    });
    expect(await switchModel(expired.chat, "chat", "b/two")).toEqual({ kind: "expired" });
    const refused = chatWith({
      setMainModel: async () => {
        throw new RouteError("the model is not in the model registry", 400);
      },
    });
    expect(await switchModel(refused.chat, "chat", "x/y")).toEqual({
      kind: "failed",
      reason: "the model is not in the model registry",
    });
  });
});
