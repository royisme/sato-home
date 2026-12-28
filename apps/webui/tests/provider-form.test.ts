// Purpose: the AI providers form (k-provform-1) starts empty, checks Save, Test and the key drop as the item says,
// sends a write with the version of the reading it was filled from (or took in a Test), never a key while `keysPage`
// is off, refills after a `Stale`, keeps what was typed after a refusal without showing the key, removes only a
// block no setting uses (reading again who uses it), and shows a Test's error. Every call goes to a fake store with a
// version, so a stale write is a real `409`, and a change of a block no longer there is the route's `404`, answered
// before the version (`channels/page/providers.ts:110`).
import { describe, expect, it, vi } from "vitest";
import { RouteError, Stale } from "../src/api";
import {
  API_KINDS,
  apiChoices,
  canSave,
  canTest,
  dropsKey,
  emptyForm,
  type Filled,
  fieldsOf,
  filledOf,
  formOf,
  keyWord,
  messageText,
  type Provider,
  type ProviderCalls,
  type ProviderFields,
  type ProvidersList,
  type ProviderTest,
  removeProvider,
  saveProvider,
  testLines,
  testProvider,
  withModel,
  withTyped,
} from "../src/providerForm";

const SECRET = "sk-typed-secret";

/** A fake models.json behind the routes: a version that every write checks and bumps, as the store does. */
function fakeStore(blocks: Provider[], keysPage = false) {
  const answer: ProviderTest = { ok: true, status: 200, models: ["m-a", "m-b", "m-c"] };
  const state = { n: 1, keysPage, blocks: structuredClone(blocks), answer };
  const calls: { call: string; args: unknown[] }[] = [];
  const version = () => `v${state.n}`;
  const read = (): ProvidersList => ({
    version: version(),
    keysPage: state.keysPage,
    providers: structuredClone(state.blocks),
  });
  const check = (at: string, fields?: ProviderFields) => {
    if (at !== version()) throw new Stale(version());
    if (fields !== undefined && Object.hasOwn(fields, "key") && !state.keysPage)
      throw new RouteError("keys.page is off", 403);
  };
  const put = (name: string, fields: ProviderFields, old: Provider | undefined) => {
    const moved = old !== undefined && (fields.api !== old.api || fields.baseUrl !== old.baseUrl);
    const keyDropped = moved && fields.key === undefined && old?.key !== "none";
    const block: Provider = {
      name,
      ...(fields.api === undefined ? {} : { api: fields.api }),
      ...(fields.baseUrl === undefined ? {} : { baseUrl: fields.baseUrl }),
      models: fields.models,
      key: fields.key !== undefined ? "set" : keyDropped ? "none" : (old?.key ?? "none"),
      users: old?.users ?? [],
    };
    state.blocks =
      old === undefined ? [...state.blocks, block] : state.blocks.map((each) => (each.name === name ? block : each));
    state.n += 1;
    return { version: version(), keyDropped };
  };
  const api: ProviderCalls = {
    listProviders: async () => {
      calls.push({ call: "list", args: [] });
      return read();
    },
    addProvider: async (fields, at) => {
      calls.push({ call: "add", args: [fields, at] });
      check(at, fields);
      const { name, ...rest } = fields;
      return put(name, rest, undefined);
    },
    changeProvider: async (name, fields, at) => {
      calls.push({ call: "change", args: [name, fields, at] });
      if (!state.blocks.some((each) => each.name === name)) throw new RouteError("no such provider", 404);
      check(at, fields);
      return put(
        name,
        fields,
        state.blocks.find((each) => each.name === name),
      );
    },
    removeProvider: async (name, at) => {
      calls.push({ call: "remove", args: [name, at] });
      check(at);
      // The store reads the live settings last (`pi-models-store.ts:447-448`): a block in use is refused with 400.
      const using = state.blocks.find((each) => each.name === name)?.users ?? [];
      if (using.length > 0) throw new RouteError(`in use by ${using.join(", ")}`, 400);
      state.blocks = state.blocks.filter((each) => each.name !== name);
      state.n += 1;
      return { version: version(), keyDropped: false };
    },
    testProvider: async (name): Promise<ProviderTest> => {
      calls.push({ call: "test", args: [name] });
      return state.answer;
    },
  };
  /** The settings that use `name` change: they live outside models.json, so its version stays. */
  const usedBy = (name: string, users: string[]) => {
    state.blocks = state.blocks.map((each) => (each.name === name ? { ...each, users } : each));
  };
  /** A change behind the page (the agent, the CLI, another tab). */
  const behind = (change: (blocks: Provider[]) => Provider[]) => {
    state.blocks = change(state.blocks);
    state.n += 1;
  };
  return { api, calls, behind, usedBy, state, read };
}

const ALPHA: Provider = {
  name: "alpha",
  api: "openai-completions",
  baseUrl: "https://a.example/v1",
  models: [{ id: "m1" }, { id: "m2" }],
  key: "set",
  users: ["controller.llm"],
};
const BETA: Provider = {
  name: "beta",
  api: "anthropic-messages",
  baseUrl: "https://b.example",
  models: [],
  key: "none",
  users: [],
};

/** The form's reading of `name` from the store's list now. */
const fill = (list: ProvidersList, name: string | null): Filled => {
  const filled = filledOf(list, name);
  if (filled === undefined) throw new Error(`no ${name}`);
  return filled;
};

describe("provider form", () => {
  it("starts a new form with nothing in it, and Save waits for an API kind", () => {
    const form = emptyForm();
    expect(form).toEqual({ name: "", api: "", baseUrl: "", key: "", models: [] });
    const filled: Filled = { version: "v1", keysPage: false, block: null };
    expect(canSave(form, filled)).toBe(false);
    expect(canSave({ ...form, name: "x", baseUrl: "https://x.example" }, filled)).toBe(false);
    expect(canSave({ ...form, api: "openai-responses" }, filled)).toBe(true);
  });

  it("offers the four API kinds, plus a block's own other kind", () => {
    expect(API_KINDS).toEqual(["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"]);
    expect(apiChoices(undefined)).toEqual(API_KINDS);
    expect(apiChoices("anthropic-messages")).toEqual(API_KINDS);
    expect(apiChoices("bedrock-converse")).toEqual([...API_KINDS, "bedrock-converse"]);
  });

  it("warns of the key drop only for a block with a key whose API kind or base URL changed and no key typed", () => {
    const alpha: Filled = { version: "v1", keysPage: true, block: ALPHA };
    const beta: Filled = { version: "v1", keysPage: true, block: BETA };
    expect(dropsKey(formOf(ALPHA), alpha)).toBe(false);
    expect(dropsKey({ ...formOf(ALPHA), models: ["m1"] }, alpha)).toBe(false);
    expect(dropsKey({ ...formOf(ALPHA), baseUrl: "https://c.example/v1" }, alpha)).toBe(true);
    expect(dropsKey({ ...formOf(ALPHA), api: "openai-responses" }, alpha)).toBe(true);
    expect(dropsKey({ ...formOf(ALPHA), api: "openai-responses", key: SECRET }, alpha)).toBe(false);
    expect(dropsKey({ ...formOf(BETA), baseUrl: "https://c.example" }, beta)).toBe(false);
    expect(dropsKey({ ...emptyForm(), api: "openai-responses" }, { version: "v1", keysPage: true, block: null })).toBe(
      false,
    );
  });

  it("disables Test after an unsaved base URL, API kind or key, and for a block not yet saved", () => {
    const alpha: Filled = { version: "v1", keysPage: true, block: ALPHA };
    expect(canTest(formOf(ALPHA), alpha)).toBe(true);
    expect(canTest({ ...formOf(ALPHA), models: [] }, alpha)).toBe(true);
    expect(canTest({ ...formOf(ALPHA), baseUrl: "https://c.example/v1" }, alpha)).toBe(false);
    expect(canTest({ ...formOf(ALPHA), api: "openai-responses" }, alpha)).toBe(false);
    expect(canTest({ ...formOf(ALPHA), key: SECRET }, alpha)).toBe(false);
    expect(canTest({ ...emptyForm(), api: "openai-responses" }, { version: "v1", keysPage: true, block: null })).toBe(
      false,
    );
  });

  it("puts a key in a write's fields only while keysPage is on and a key is typed", () => {
    const off: Filled = { version: "v1", keysPage: false, block: ALPHA };
    const on: Filled = { ...off, keysPage: true };
    expect(Object.hasOwn(fieldsOf({ ...formOf(ALPHA), key: SECRET }, off), "key")).toBe(false);
    expect(Object.hasOwn(fieldsOf(formOf(ALPHA), on), "key")).toBe(false);
    expect(fieldsOf({ ...formOf(ALPHA), key: SECRET }, on)).toEqual({
      api: "openai-completions",
      baseUrl: "https://a.example/v1",
      models: [{ id: "m1" }, { id: "m2" }],
      key: SECRET,
    });
  });

  it("a typed model id can be added beside a Test that listed ids", async () => {
    const store = fakeStore([BETA]);
    const tested = await testProvider(store.api, fill(store.read(), "beta"));
    expect(tested.test?.models).toEqual(["m-a", "m-b", "m-c"]);
    if (!tested.filled) throw new Error("no reading taken");
    // The field and `Add model` show with or without a Test (`ProviderPage.tsx`, shot `desktop-light-provider.png`).
    let models = withModel(formOf(BETA).models, "m-a", true);
    models = withTyped(models, " m-201 ");
    models = withTyped(models, "m-201");
    expect(models).toEqual(["m-a", "m-201"]);
    const saved = await saveProvider(store.api, tested.filled, { ...formOf(BETA), models });
    expect(saved.message).toBeUndefined();
    const put = store.calls.find((each) => each.call === "change");
    expect(put?.args[1]).toMatchObject({ models: [{ id: "m-a" }, { id: "m-201" }] });
  });

  it("ticks and unticks only the form's ids, and adds a typed id once", () => {
    const ids = ["m1"];
    expect(withModel(ids, "m-a", true)).toEqual(["m1", "m-a"]);
    expect(withModel(["m1", "m-a"], "m-a", true)).toEqual(["m1", "m-a"]);
    expect(withModel(["m1", "m-a"], "m-a", false)).toEqual(["m1"]);
    expect(ids).toEqual(["m1"]);
    expect(withTyped(["m1"], "  m9 ")).toEqual(["m1", "m9"]);
    expect(withTyped(["m1", "m9"], "m9")).toEqual(["m1", "m9"]);
    expect(withTyped(["m1"], "   ")).toEqual(["m1"]);
  });

  it("the CLI case: a key set behind the page, then Test takes the new reading and Save gets no 409", async () => {
    const store = fakeStore([ALPHA, BETA]);
    let filled = fill(store.read(), "beta");
    let form = formOf(BETA);
    // Save beta with no key while keys.page is off.
    const saved = await saveProvider(store.api, filled, form);
    expect(store.calls[0]).toEqual({ call: "change", args: ["beta", fieldsOf(form, filled), "v1"] });
    expect(saved.message).toBeUndefined();
    if (!saved.page) throw new Error("no page");
    ({ filled, form } = saved.page);
    expect(filled.version).toBe("v2");
    // The owner runs `homeagent provider key beta` on the Mac: the version and beta's key state change.
    store.behind((blocks) => blocks.map((each) => (each.name === "beta" ? { ...each, key: "set" as const } : each)));
    const tested = await testProvider(store.api, filled);
    expect(tested.test).toEqual({ ok: true, status: 200, models: ["m-a", "m-b", "m-c"] });
    if (!tested.filled) throw new Error("no reading taken");
    filled = tested.filled;
    expect(filled.version).toBe("v3");
    expect(filled.block?.key).toBe("set");
    form = { ...form, models: withModel(withModel(form.models, "m-a", true), "m-c", true) };
    const again = await saveProvider(store.api, filled, form);
    expect(again.message).toBeUndefined();
    expect(store.calls.find((each, index) => index > 1 && each.call === "change")?.args[2]).toBe("v3");
    const row = again.list?.providers.find((each) => each.name === "beta");
    expect(row?.models).toEqual([{ id: "m-a" }, { id: "m-c" }]);
    expect(keyWord(row?.key ?? "none")).toBe("providers.key.set");
  });

  it("keeps the form's unsaved ids when Test takes the reading", async () => {
    const store = fakeStore([ALPHA]);
    const filled = fill(store.read(), "alpha");
    const tested = await testProvider(store.api, filled);
    expect(tested.page).toBeUndefined();
    expect(tested.filled?.version).toBe("v1");
  });

  it("a Test whose read shows beta's base URL changed refills and does not test", async () => {
    const store = fakeStore([ALPHA, BETA]);
    const filled = fill(store.read(), "beta");
    store.behind((blocks) =>
      blocks.map((each) => (each.name === "beta" ? { ...each, baseUrl: "https://moved.example" } : each)),
    );
    const outcome = await testProvider(store.api, filled);
    expect(store.calls.map((each) => each.call)).toEqual(["list"]);
    expect(outcome.message).toEqual({ kind: "stale" });
    expect(outcome.test).toBeNull();
    expect(outcome.page?.filled.version).toBe("v2");
    expect(outcome.page?.form.baseUrl).toBe("https://moved.example");
  });

  it("a Stale on Save refills from the new read and empties the key field", async () => {
    const store = fakeStore([ALPHA], true);
    const filled = fill(store.read(), "alpha");
    store.behind((blocks) => blocks);
    const outcome = await saveProvider(store.api, filled, {
      ...formOf(ALPHA),
      baseUrl: "https://typed.example",
      key: SECRET,
    });
    expect(outcome.message).toEqual({ kind: "stale" });
    expect(outcome.page?.filled.version).toBe("v2");
    expect(outcome.page?.form).toEqual(formOf(ALPHA));
    expect(outcome.page?.form.key).toBe("");
    expect(outcome.test).toBeNull();
  });

  it("save of a provider removed elsewhere answers 404, rereads, empties the key and shows the list", async () => {
    const store = fakeStore([ALPHA, BETA], true);
    const filled = fill(await store.api.listProviders(), "alpha");
    // Removed in another tab or by the agent's provider tool: the route answers 404 before it checks the version.
    store.behind((blocks) => blocks.filter((each) => each.name !== "alpha"));
    const outcome = await saveProvider(store.api, filled, { ...formOf(ALPHA), key: SECRET });
    expect(store.calls.map((each) => each.call)).toEqual(["list", "change", "list"]);
    expect(outcome.message).toEqual({ kind: "stale" });
    expect(messageText("en", { kind: "stale" })).toBe(
      "The providers changed since this page read them; this shows them as they are now.",
    );
    expect(outcome.clearKey).toBe(true);
    expect(outcome.test).toBeNull();
    // alpha's form is not shown: the page goes back to the list, which lacks alpha.
    expect(outcome.page).toBeNull();
    expect(outcome.list?.providers.map((each) => each.name)).toEqual(["beta"]);
  });

  it("a 400 keeps the typed values and shows the route's text, without the typed key", async () => {
    const store = fakeStore([ALPHA], true);
    const filled = fill(store.read(), "alpha");
    const typed = { ...formOf(ALPHA), baseUrl: "ftp://typed", key: SECRET };
    const api: ProviderCalls = {
      ...store.api,
      changeProvider: async () => {
        throw new RouteError(`baseUrl is an http: or https: address, not ${SECRET}`, 400);
      },
    };
    const outcome = await saveProvider(api, filled, typed);
    expect(outcome.page).toBeUndefined();
    expect(outcome.clearKey).toBeUndefined();
    expect(outcome.message?.kind).toBe("text");
    const text = outcome.message?.kind === "text" ? outcome.message.text : "";
    expect(text).toContain("baseUrl is an http: or https: address");
    expect(text).not.toContain(SECRET);
  });

  it("a 403 on save empties the key and rereads", async () => {
    const store = fakeStore([ALPHA], true);
    let filled = fill(store.read(), "alpha");
    let form = { ...formOf(ALPHA), key: SECRET };
    store.state.keysPage = false;
    const outcome = await saveProvider(store.api, filled, form);
    expect(store.calls.map((each) => each.call)).toEqual(["change", "list"]);
    expect(outcome.message).toEqual({ kind: "text", text: "keys.page is off" });
    expect(outcome.clearKey).toBe(true);
    if (outcome.clearKey) form = { ...form, key: "" };
    if (!outcome.filled) throw new Error("no reading taken");
    filled = outcome.filled;
    // keysPage false: the page shows the CLI line instead of the field.
    expect(filled.keysPage).toBe(false);
    // The switch turned on later: the next reading brings the field back, empty.
    store.state.keysPage = true;
    const tested = await testProvider(store.api, filled);
    expect(tested.filled?.keysPage).toBe(true);
    expect(form.key).toBe("");
  });

  it("a reread that takes keysPage off empties the hidden key draft", async () => {
    const store = fakeStore([ALPHA], true);
    const filled = fill(store.read(), "alpha");
    let form = { ...formOf(ALPHA), key: SECRET };
    expect(canTest(form, filled)).toBe(false);
    // keys.page is turned off on the Mac; Remove of the block in use reads again.
    store.state.keysPage = false;
    const outcome = await removeProvider(store.api, filled, form.key);
    expect(outcome.message).toEqual({ kind: "inUse", users: ["controller.llm"] });
    expect(outcome.filled?.keysPage).toBe(false);
    expect(outcome.clearKey).toBe(true);
    if (outcome.clearKey) form = { ...form, key: "" };
    if (!outcome.filled) throw new Error("no reading taken");
    // No hidden draft: Test opens, and a moved address warns of the key drop.
    expect(canTest(form, outcome.filled)).toBe(true);
    expect(dropsKey({ ...form, baseUrl: "https://moved.example" }, outcome.filled)).toBe(true);
  });

  it("a refused write empties the key field before the list is read again", async () => {
    const store = fakeStore([ALPHA, BETA], true);
    const save = fill(store.read(), "alpha");
    const remove = fill(store.read(), "beta");
    store.behind((blocks) => blocks);
    let release = () => {};
    const order: string[] = [];
    const api: ProviderCalls = {
      ...store.api,
      listProviders: async () => {
        order.push("list");
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return store.read();
      },
    };
    for (const flow of [
      () => saveProvider(api, save, { ...formOf(ALPHA), key: SECRET }, () => order.push("refused")),
      () => removeProvider(api, remove, SECRET, () => order.push("refused")),
    ]) {
      order.length = 0;
      const running = flow();
      await vi.waitFor(() => expect(order).toEqual(["refused", "list"]));
      release();
      const outcome = await running;
      expect(outcome.message).toEqual({ kind: "stale" });
      expect(outcome.clearKey).toBe(true);
    }
  });

  it("a stored base URL with spaces around it is not an edit and is sent as stored", async () => {
    const padded: Provider = { ...ALPHA, baseUrl: "https://a.example/v1 " };
    const store = fakeStore([padded]);
    const filled = fill(store.read(), "alpha");
    const form = { ...formOf(padded), models: ["m1"] };
    expect(canTest(form, filled)).toBe(true);
    expect(dropsKey(form, filled)).toBe(false);
    expect(dropsKey({ ...form, baseUrl: "https://a.example/v1" }, filled)).toBe(false);
    expect(fieldsOf({ ...form, baseUrl: " https://a.example/v1" }, filled).baseUrl).toBe("https://a.example/v1 ");
    const saved = await saveProvider(store.api, filled, form);
    expect(saved.message).toBeUndefined();
    expect(store.calls[0]?.args[1]).toMatchObject({ baseUrl: "https://a.example/v1 ", models: [{ id: "m1" }] });
  });

  it("an Add whose read after the 201 fails shows the list with that error, never the Add form again", async () => {
    const store = fakeStore([ALPHA]);
    const filled = fill(store.read(), null);
    const api: ProviderCalls = {
      ...store.api,
      listProviders: async () => {
        throw new Error("the connection dropped");
      },
    };
    const form = { ...emptyForm(), name: "gamma", api: "openai-completions", baseUrl: "https://g.example/v1" };
    const outcome = await saveProvider(api, filled, form);
    expect(store.calls.map((each) => each.call)).toEqual(["add"]);
    expect(outcome.page).toBeNull();
    expect(outcome.listError).toBe("the connection dropped");
  });

  it("adding opens the new block's page", async () => {
    const store = fakeStore([ALPHA]);
    const filled = fill(store.read(), null);
    const form = { ...emptyForm(), name: " gamma ", api: "openai-completions", baseUrl: "https://g.example/v1" };
    const outcome = await saveProvider(store.api, filled, form);
    expect(store.calls[0]).toEqual({
      call: "add",
      args: [{ name: "gamma", api: "openai-completions", baseUrl: "https://g.example/v1", models: [] }, "v1"],
    });
    expect(outcome.page?.filled.block?.name).toBe("gamma");
    expect(outcome.page?.form.name).toBe("gamma");
  });

  it("remove after the owner moves the setting rereads, confirms, then removes", async () => {
    const store = fakeStore([ALPHA, BETA]);
    let filled = fill(store.read(), "alpha");
    // The owner points controller.llm elsewhere, but task.llm now uses alpha.
    store.usedBy("alpha", ["task.llm"]);
    const first = await removeProvider(store.api, filled, "");
    expect(first.message).toEqual({ kind: "inUse", users: ["task.llm"] });
    expect(first.filled?.block?.users).toEqual(["task.llm"]);
    if (!first.filled) throw new Error("no reading taken");
    filled = first.filled;
    // The owner moves task.llm too: the same version, no users.
    store.usedBy("alpha", []);
    const second = await removeProvider(store.api, filled, "");
    expect(second.message).toBeUndefined();
    expect(second.page).toBeUndefined();
    expect(second.filled?.version).toBe("v1");
    expect(second.filled?.block?.users).toEqual([]);
    expect(store.calls.filter((each) => each.call === "remove")).toEqual([]);
    if (!second.filled) throw new Error("no reading taken");
    // The danger zone now confirms; Remove again writes once, with that version.
    const third = await removeProvider(store.api, second.filled, "");
    expect(store.calls.filter((each) => each.call === "remove")).toEqual([{ call: "remove", args: ["alpha", "v1"] }]);
    expect(third.page).toBeNull();
    expect(third.list?.providers.map((each) => each.name)).toEqual(["beta"]);
  });

  it("Remove shows the store's own in-use refusal when a setting takes the block after the reading", async () => {
    const store = fakeStore([BETA]);
    const filled = fill(store.read(), "beta");
    store.usedBy("beta", ["voice.llm"]);
    const outcome = await removeProvider(store.api, filled, "");
    expect(store.calls.map((each) => each.call)).toEqual(["remove"]);
    expect(outcome.message).toEqual({ kind: "text", text: "in use by voice.llm" });
    expect(outcome.page).toBeUndefined();
  });

  it("a Test that answers ok with an error shows that error", async () => {
    const store = fakeStore([BETA]);
    store.state.answer = { ok: true, status: 200, models: [], error: "the answer holds no model list" };
    const outcome = await testProvider(store.api, fill(store.read(), "beta"));
    if (!outcome.test) throw new Error("no result");
    expect(testLines("en", outcome.test)).toEqual(["Answered 200: 0 models.", "the answer holds no model list"]);
    expect(testLines("en", { ok: true, status: 200, models: ["m-a"] })).toEqual(["Answered 200: 1 models."]);
    expect(testLines("en", { ok: false, status: 401, models: [], error: "the endpoint refused the key" })).toEqual([
      "Not answered (401): the endpoint refused the key",
    ]);
  });

  it("a successful Remove shows the list", async () => {
    const store = fakeStore([ALPHA, BETA]);
    const outcome = await removeProvider(store.api, fill(store.read(), "beta"), "");
    expect(store.calls).toEqual([
      { call: "remove", args: ["beta", "v1"] },
      { call: "list", args: [] },
    ]);
    expect(outcome.page).toBeNull();
    expect(outcome.list?.providers.map((each) => each.name)).toEqual(["alpha"]);
  });
});
