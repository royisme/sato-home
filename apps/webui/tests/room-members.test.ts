// Purpose: the drawer's "Manage bots" (k-webui-uxfix-1) toggles one bot in or out of a space's members, writes
// them through `setMembers` over the bots list's version, reads the bots again, and turns a `409`, a space the
// list lost, an expired token and a refusal into its outcomes.
import { describe, expect, it, vi } from "vitest";
import { type BotsList, RouteError, Stale } from "../src/api";
import { MEMBERS_MAX, type MembersChat, saveMembers, toggledMembers } from "../src/RoomMembers";

const BOTS: BotsList = {
  bots: [],
  spaces: [{ conv: "thread:id:1", name: "法语", members: ["a", "b"], version: "v1" }],
  models: [],
  thinking: [],
};

/** A members chat over `BOTS` whose `setMembers` is `setMembers`. */
function chatWith(setMembers: MembersChat["api"]["setMembers"]) {
  const refreshBots = vi.fn(async () => {});
  const chat: MembersChat = { locale: "en", state: () => ({ bots: BOTS }), refreshBots, api: { setMembers } };
  return { chat, refreshBots };
}

describe("toggled members", () => {
  it("adds a bot at the end once and removes it keeping the others' order", () => {
    expect(toggledMembers(["a", "b"], "c", true)).toEqual(["a", "b", "c"]);
    expect(toggledMembers(["a", "b"], "a", true)).toEqual(["b", "a"]);
    expect(toggledMembers(["a", "b", "c"], "b", false)).toEqual(["a", "c"]);
    expect(toggledMembers([], "x", false)).toEqual([]);
    expect(MEMBERS_MAX).toBe(8);
  });
});

describe("save members", () => {
  it("writes the members over the list's version and reads the bots again", async () => {
    const setMembers = vi.fn(async () => "v2");
    const { chat, refreshBots } = chatWith(setMembers);
    expect(await saveMembers(chat, "thread:id:1", ["a", "b", "c"])).toEqual({ kind: "done" });
    expect(setMembers).toHaveBeenCalledExactlyOnceWith("thread:id:1", ["a", "b", "c"], "v1");
    expect(refreshBots).toHaveBeenCalledOnce();
  });

  it("reads the bots again and ends stale on a 409 or a space the list no longer holds", async () => {
    const stale = chatWith(async () => {
      throw new Stale("v9");
    });
    expect(await saveMembers(stale.chat, "thread:id:1", ["a"])).toEqual({ kind: "stale" });
    expect(stale.refreshBots).toHaveBeenCalledOnce();
    const setMembers = vi.fn(async () => "v2");
    const gone = chatWith(setMembers);
    expect(await saveMembers(gone.chat, "thread:id:7", ["a"])).toEqual({ kind: "stale" });
    expect(setMembers).not.toHaveBeenCalled();
  });

  it("ends expired on 403 token required and failed with the reason otherwise", async () => {
    const expired = chatWith(async () => {
      throw new RouteError("token required", 403);
    });
    expect(await saveMembers(expired.chat, "thread:id:1", ["a"])).toEqual({ kind: "expired" });
    const refused = chatWith(async () => {
      throw new RouteError("members is a list of at most 8 bot names", 400);
    });
    expect(await saveMembers(refused.chat, "thread:id:1", ["a"])).toEqual({
      kind: "failed",
      reason: "members is a list of at most 8 bot names",
    });
  });
});
