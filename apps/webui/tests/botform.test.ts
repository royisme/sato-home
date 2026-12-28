// Purpose: the bot form's save (k-botform-1) makes the route calls the spec names, in order, with the
// versions the form knows (its opening read, then its own writes, or Reload's read), changes only this
// bot in a space's members, starts empty, never turns back into a create form, and takes 3,000 characters.
import { describe, expect, it } from "vitest";
import { type Bot, type BotsList, Stale } from "../src/api";
import {
  BOT_SUGGESTIONS,
  type BotWrites,
  choiceOf,
  draftOf,
  knownOf,
  membersWith,
  reloaded,
  saveBot,
} from "../src/botSave";
import { INPUT_LIMITS, instructionsTooLong } from "../src/ui";

const BOT_A: Bot = { name: "a", model: "openai/gpt-5", text: "Plans trips.", version: "va", spaces: ["周末计划"] };
const LIST: BotsList = {
  bots: [BOT_A],
  spaces: [
    { conv: "thread:周末计划", name: "周末计划", members: ["x", "a", "y"], version: "v1" },
    { conv: "thread:法语", name: "法语", members: ["x"], version: "v2" },
    { conv: "thread:闲聊", name: "闲聊", members: [], version: "v3" },
  ],
  models: ["openai/gpt-5", "google/gemini-3.8-flash"],
  thinking: ["off", "low", "high"],
};

/** A fake of the three writes: each call is recorded; `failAt` makes that call (1-based) reject. */
function fakeWrites(failAt?: number, error: unknown = new Error("members: at most 8")) {
  const calls: { op: string; args: unknown[] }[] = [];
  let fail = failAt;
  const record = (op: string, args: unknown[]): Promise<string> => {
    calls.push({ op, args });
    return calls.length === fail ? Promise.reject(error) : Promise.resolve(`v${calls.length + 10}`);
  };
  const api: BotWrites = {
    createBot: (...args) => record("createBot", args),
    updateBot: (...args) => record("updateBot", args),
    setMembers: (...args) => record("setMembers", args),
  };
  return {
    api,
    calls,
    /** Forgets the calls so far and lets every later call succeed: the owner's second Save. */
    again: () => {
      calls.length = 0;
      fail = undefined;
    },
  };
}

const OPEN_A = knownOf(BOT_A, LIST);
const OPEN_NEW = knownOf(undefined, LIST);

describe("membersWith", () => {
  it("adds only this bot at the end and keeps the others in order", () => {
    expect(membersWith(["x", "y"], "a", true)).toEqual(["x", "y", "a"]);
    expect(membersWith(["x", "a", "y"], "a", true)).toEqual(["x", "a", "y"]);
  });
  it("removes only this bot and keeps the others in order", () => {
    expect(membersWith(["x", "a", "y"], "a", false)).toEqual(["x", "y"]);
    expect(membersWith(["x", "y"], "a", false)).toEqual(["x", "y"]);
  });
});

describe("the create form", () => {
  it("starts with an empty name and text and no suggestion", () => {
    const draft = draftOf(choiceOf(OPEN_NEW));
    expect(draft.name).toBe("");
    expect(draft.purpose).toBe("");
    expect(draft.suggestionId).toBeNull();
    expect(BOT_SUGGESTIONS).toEqual([]);
    expect(choiceOf(OPEN_NEW)).toEqual({ name: "", model: "", thinking: "", text: "", spaces: [] });
    expect(OPEN_NEW.bot).toBeNull();
  });
  it("an edit starts from the bot's fields and the spaces whose members hold it", () => {
    expect(choiceOf(OPEN_A)).toEqual({
      name: "a",
      model: "openai/gpt-5",
      thinking: "",
      text: "Plans trips.",
      spaces: ["thread:周末计划"],
    });
  });
});

describe("the text cap", () => {
  it("is 3,000 characters through the input-limits stand-in, which the copied form's submit checks", () => {
    expect(INPUT_LIMITS.agentDescription).toBe(3_000);
    // `FirstAgentSetup.tsx:199-200`: `canSubmit` is false while `instructionsTooLong(purpose)`.
    expect(instructionsTooLong("x".repeat(2_500))).toBe(false);
    expect(instructionsTooLong("x".repeat(3_000))).toBe(false);
    expect(instructionsTooLong("x".repeat(3_001))).toBe(true);
  });
});

describe("saveBot", () => {
  it("a create with two checked spaces makes three calls in order", async () => {
    const { api, calls } = fakeWrites();
    const choice = { name: "b", model: "", thinking: "low", text: "", spaces: ["thread:闲聊", "thread:法语"] };
    expect(await saveBot(api, OPEN_NEW, choice)).toMatchObject({ ok: true });
    expect(calls).toEqual([
      { op: "createBot", args: [{ name: "b", thinking: "low", text: "" }] },
      { op: "setMembers", args: ["thread:法语", ["x", "b"], "v2"] },
      { op: "setMembers", args: ["thread:闲聊", ["b"], "v3"] },
    ]);
  });
  it("a create stops at the first failure and names its step", async () => {
    const { api, calls } = fakeWrites(2);
    const choice = { name: "b", model: "", thinking: "", text: "t", spaces: ["thread:闲聊", "thread:法语"] };
    const result = await saveBot(api, OPEN_NEW, choice);
    expect(result).toMatchObject({ ok: false, step: { kind: "space", name: "法语" } });
    expect(calls.map((call) => call.op)).toEqual(["createBot", "setMembers"]);
  });
  it("a create that fails stops before any members call and stays a create form", async () => {
    const { api, calls } = fakeWrites(1, new Stale("vx"));
    const choice = { name: "a", model: "", thinking: "", text: "", spaces: ["thread:法语"] };
    const result = await saveBot(api, OPEN_NEW, choice);
    expect(result).toMatchObject({ ok: false, step: { kind: "bot" } });
    expect(result.known.bot).toBeNull();
    expect(calls).toHaveLength(1);
  });
  it("a create whose second setMembers failed, saved again, sends only that space with its opening version", async () => {
    const { api, calls, again } = fakeWrites(3);
    const choice = { name: "b", model: "", thinking: "", text: "t", spaces: ["thread:法语", "thread:闲聊"] };
    const first = await saveBot(api, OPEN_NEW, choice);
    expect(first).toMatchObject({ ok: false, step: { kind: "space", name: "闲聊" } });
    // Once createBot succeeded the form is the bot's edit form.
    expect(first.known.bot).toEqual({ name: "b", model: "", thinking: "", text: "t", version: "v11" });
    again();
    expect(await saveBot(api, first.known, choice)).toMatchObject({ ok: true });
    expect(calls).toEqual([{ op: "setMembers", args: ["thread:闲聊", ["b"], "v3"] }]);
  });
  it("an edit whose updateBot succeeded and setMembers failed, saved again, sends the same setMembers only", async () => {
    const { api, calls, again } = fakeWrites(2);
    const choice = { ...choiceOf(OPEN_A), text: "Plans trips and meals.", spaces: ["thread:周末计划", "thread:法语"] };
    const first = await saveBot(api, OPEN_A, choice);
    expect(first).toMatchObject({ ok: false, step: { kind: "space", name: "法语" } });
    expect(first.known.bot?.version).toBe("v11");
    again();
    expect(await saveBot(api, first.known, choice)).toMatchObject({ ok: true });
    expect(calls).toEqual([{ op: "setMembers", args: ["thread:法语", ["x", "a"], "v2"] }]);
  });
  it("a 404 from updateBot leaves the edit form, never a create form", async () => {
    const { api, calls, again } = fakeWrites(1, new Error("no such bot"));
    const choice = { ...choiceOf(OPEN_A), text: "Plans trips and meals." };
    const first = await saveBot(api, OPEN_A, choice);
    expect(first).toMatchObject({ ok: false, step: { kind: "bot" } });
    expect(first.known.bot).toEqual(OPEN_A.bot);
    // Reload's read lacks the bot: the form stays its edit form, so Save sends updateBot again, no createBot.
    const gone = reloaded(first.known, { ...LIST, bots: [] });
    expect(gone.bot).toEqual(OPEN_A.bot);
    again();
    await saveBot(api, gone, choice);
    expect(calls.map((call) => call.op)).toEqual(["updateBot"]);
  });
  it("a Stale, then Reload, then Save sends the reread version", async () => {
    const { api, calls, again } = fakeWrites(1, new Stale("vz"));
    const choice = { ...choiceOf(OPEN_A), text: "Plans trips and meals." };
    const first = await saveBot(api, OPEN_A, choice);
    expect(first).toMatchObject({ ok: false, step: { kind: "bot" } });
    // A failed save adopts no version: the form still knows the opening one.
    expect(first.known.bot?.version).toBe("va");
    const fresh: BotsList = {
      ...LIST,
      bots: [{ ...BOT_A, text: "Plans trips (agent).", version: "vz" }],
      spaces: LIST.spaces.map((space) => (space.conv === "thread:法语" ? { ...space, version: "v9" } : space)),
    };
    const known = reloaded(first.known, fresh);
    const typed = { ...choiceOf(known), text: "Plans trips and meals.", spaces: ["thread:周末计划", "thread:法语"] };
    again();
    expect(await saveBot(api, known, typed)).toMatchObject({ ok: true });
    expect(calls).toEqual([
      { op: "updateBot", args: ["a", { model: "openai/gpt-5", text: "Plans trips and meals.", version: "vz" }] },
      { op: "setMembers", args: ["thread:法语", ["x", "a"], "v9"] },
    ]);
  });
  it("an edit that changes only the spaces sends no updateBot", async () => {
    const { api, calls } = fakeWrites();
    const choice = { ...choiceOf(OPEN_A), spaces: ["thread:法语"] };
    expect(await saveBot(api, OPEN_A, choice)).toMatchObject({ ok: true });
    expect(calls).toEqual([
      { op: "setMembers", args: ["thread:周末计划", ["x", "y"], "v1"] },
      { op: "setMembers", args: ["thread:法语", ["x", "a"], "v2"] },
    ]);
  });
  it("an edit of the text sends updateBot with the version it opened with, and no members call", async () => {
    const { api, calls } = fakeWrites();
    const choice = { ...choiceOf(OPEN_A), text: "Plans trips and meals." };
    expect(await saveBot(api, OPEN_A, choice)).toMatchObject({ ok: true });
    expect(calls).toEqual([
      { op: "updateBot", args: ["a", { model: "openai/gpt-5", text: "Plans trips and meals.", version: "va" }] },
    ]);
  });
  it("an edit of the text keeps a model the list does not offer", async () => {
    const { api, calls } = fakeWrites();
    const known = knownOf({ ...BOT_A, model: "anthropic/custom" }, LIST);
    await saveBot(api, known, { ...choiceOf(known), text: "New text." });
    expect(calls).toEqual([
      { op: "updateBot", args: ["a", { model: "anthropic/custom", text: "New text.", version: "va" }] },
    ]);
  });
  it("an edit to the default model sends no model", async () => {
    const { api, calls } = fakeWrites();
    await saveBot(api, OPEN_A, { ...choiceOf(OPEN_A), model: "" });
    expect(calls).toEqual([{ op: "updateBot", args: ["a", { text: "Plans trips.", version: "va" }] }]);
  });
});
