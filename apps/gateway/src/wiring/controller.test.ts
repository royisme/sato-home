// Purpose: controllerOf selects thread models with fallback, routes voice brain turns to the normal controller, and reads the mouth model live per turn; mindModels validates the start-up strong model against the turn's registry.
import { afterEach, describe, expect, it, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { modelRig } from "../../test/model-fixture";
import { controllerOf, mindModels } from "./controller";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const CHOICE = { provider: "magpie", model: "auto/claude-sonnet", thinking: "medium" };

/** The thread index's names of two keys (`threads.nameOf`, k-spaceid-1). */
const NAMES: Record<string, string> = { "thread:id:1": "法语", "thread:id:2": "面试" };

function setup(files: Record<string, string>) {
  const personaDir = mkdtempSync(join(tmpdir(), "ha-thread-model-"));
  roots.push(personaDir);
  mkdirSync(join(personaDir, "threads"));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(personaDir, "threads", `${name}.md`), text);
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  const choose = controllerOf({ nameOf: (conv) => NAMES[conv],
    choice: () => CHOICE,
    mind: () => CHOICE,
    known: (ref) => ref.provider === "magpie" && ref.model === "auto/gpt-6.1-sol",
    personaDir,
    onStage: (stage, fields) => { stages.push({ stage, fields }); },
  });
  return { choose, stages };
}

test("a known model line is used with the choice's thinking level", () => {
  const { choose, stages } = setup({ 法语: "model: magpie/auto/gpt-6.1-sol\n每天十个词。" });
  expect(choose("thread:id:1", "brain")).toEqual({ provider: "magpie", model: "auto/gpt-6.1-sol", thinking: "medium" });
  expect(stages).toEqual([]);
});

test("an unknown model falls back to the choice and writes thread_model_unknown", () => {
  const { choose, stages } = setup({ 法语: "model: other/nowhere\ntext" });
  expect(choose("thread:id:1", "brain")).toEqual(CHOICE);
  expect(stages).toEqual([{ stage: "thread_model_unknown", fields: { thread: "法语", provider: "other", model: "nowhere" } }]);
});

test("a model line with no / falls back and writes the stage line with the whole value as provider", () => {
  const { choose, stages } = setup({ 法语: "model: gpt-6\ntext" });
  expect(choose("thread:id:1", "brain")).toEqual(CHOICE);
  expect(stages).toEqual([{ stage: "thread_model_unknown", fields: { thread: "法语", provider: "gpt-6", model: "" } }]);
});

test("no file, and a file with no model line, fall back with no stage line; other conversations keep the choice", () => {
  const { choose, stages } = setup({ 面试: "just text" });
  expect(choose("thread:id:1", "brain")).toEqual(CHOICE);
  expect(choose("thread:id:2", "brain")).toEqual(CHOICE);
  expect(choose("telegram", "brain")).toEqual(CHOICE);
  expect(stages).toEqual([]);
});

test("a voice brain turn uses the same choice as Telegram, with no special model when the mouth is off (k-mouthswitch-1)", () => {
  const personaDir = mkdtempSync(join(tmpdir(), "ha-voice-model-"));
  roots.push(personaDir);
  const mouth = { provider: "magpie", model: "mouth", thinking: "low" };
  const strong = { provider: "magpie", model: "strong", thinking: "high" };
  const choose = controllerOf({ nameOf: () => undefined, choice: () => CHOICE, mind: () => mouth, strong, known: () => true, personaDir, onStage: () => {} });
  expect(choose("device", "brain")).toBe(CHOICE);
  expect(choose("page", "brain")).toBe(CHOICE);
  expect(choose("telegram", "brain")).toBe(CHOICE);
  expect(choose("self", "brain")).toBe(strong);
  expect(choose("device", "mouth")).toBe(mouth);
});

test("a mouth turn reads the live controller.mouth: after a save the next mouth turn runs on it, with no restart (k-mouthpick-1)", () => {
  const personaDir = mkdtempSync(join(tmpdir(), "ha-mouth-live-"));
  roots.push(personaDir);
  // The live read the holder takes: the object a save replaces, as saveConfig's Object.assign does.
  const held = { mouth: { provider: "google", model: "gemini-3.5-flash-lite", thinking: "minimal" }, mouthEnabled: true };
  const rig = modelRig("pi", { minds: { read: () => held, known: () => true } });
  const choose = controllerOf({ nameOf: () => undefined, choice: () => CHOICE, mind: (name) => rig.choice.mind(name), known: () => true, personaDir, onStage: () => {} });
  expect(choose("device", "mouth").model).toBe("gemini-3.5-flash-lite");
  held.mouth = { provider: "google", model: "gemini-3.5-flash", thinking: "minimal" };
  expect(choose("device", "mouth").model).toBe("gemini-3.5-flash");
});

describe("mindModels (d-strongknown-1)", () => {
  // A configured strong model the turn's registry lacks falls back to the /model choice with one stage line, so a self turn never throws for it.
  // The mouth is not a start-up read: `choice.mind` reads it live per turn (k-mouthpick-1).
  const STRONG = { provider: "magpie", model: "auto/gpt-6.1-sol", thinking: "high" };

  it("drops an unknown strong model and stages strong_model_unknown", () => {
    // Purpose: when known is false for strong, strong is undefined and strong_model_unknown is staged once.
    const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
    const res = mindModels(
      { strong: STRONG },
      () => false,
      (stage, fields) => stages.push({ stage, fields }),
    );
    expect(res).toEqual({ strong: undefined });
    expect(stages).toEqual([
      { stage: "strong_model_unknown", fields: { provider: "magpie", model: "auto/gpt-6.1-sol" } },
    ]);
  });

  it("keeps a known strong model with no stage line", () => {
    // Purpose: when strong is in the turn's registry, it is kept and nothing is staged.
    const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
    expect(mindModels({ strong: STRONG }, () => true, (stage, fields) => stages.push({ stage, fields }))).toEqual({ strong: STRONG });
    expect(stages).toEqual([]);
  });

  it("returns no strong when none is configured, with no stage line", () => {
    // Purpose: an absent controller.strong stages nothing; the agent's own turns run on the owner's choice.
    const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
    expect(mindModels({}, () => false, (stage, fields) => stages.push({ stage, fields }))).toEqual({ strong: undefined });
    expect(stages).toEqual([]);
  });

  it("controllerOf with an unknown strong model returns choice() for self brain turns", () => {
    // Purpose: when mindModels drops an unknown strong model, controllerOf routes self brain turns to choice().
    const { strong } = mindModels({ strong: STRONG }, () => false, () => {});
    const personaDir = mkdtempSync(join(tmpdir(), "ha-self-model-"));
    roots.push(personaDir);
    const choose = controllerOf({ nameOf: () => undefined,
      choice: () => CHOICE,
      mind: () => CHOICE,
      strong,
      known: () => true,
      personaDir,
      onStage: () => {},
    });
    expect(choose("self", "brain")).toEqual(CHOICE);
  });
});

test("a bot's turn runs on its known model at its thinking level, and an unknown model falls back to the choice with one stage line (k-bot-1)", () => {
  // Purpose: prove a bot's file names its model and thinking, a thread's model line is not used in a bot's turn, and a typo never breaks the turn.
  const personaDir = mkdtempSync(join(tmpdir(), "ha-bot-model-"));
  roots.push(personaDir);
  mkdirSync(join(personaDir, "threads"));
  mkdirSync(join(personaDir, "bots"));
  writeFileSync(join(personaDir, "threads", "法语.md"), "model: magpie/auto/gpt-6.1-sol\nmembers: a, b, c\ntext");
  writeFileSync(join(personaDir, "bots", "a.md"), "model: magpie/auto/gpt-6.1-sol\nthinking: high\n只说法语。");
  writeFileSync(join(personaDir, "bots", "b.md"), "model: other/nowhere\ntext");
  writeFileSync(join(personaDir, "bots", "c.md"), "thinking: low\ntext");
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  const choose = controllerOf({ nameOf: (conv) => NAMES[conv],
    choice: () => CHOICE,
    mind: () => CHOICE,
    known: (ref) => ref.provider === "magpie" && ref.model === "auto/gpt-6.1-sol",
    personaDir,
    onStage: (stage, fields) => { stages.push({ stage, fields }); },
  });
  expect(choose("thread:id:1", "brain", "a")).toEqual({ provider: "magpie", model: "auto/gpt-6.1-sol", thinking: "high" });
  expect(stages).toEqual([]);
  expect(choose("thread:id:1", "brain", "b")).toEqual(CHOICE);
  expect(stages).toEqual([{ stage: "bot_model_unknown", fields: { bot: "b", provider: "other", model: "nowhere" } }]);
  // No model line: the brain's choice, not the thread's model, at the bot's own thinking level.
  expect(choose("thread:id:1", "brain", "c")).toEqual({ ...CHOICE, thinking: "low" });
  // With no identity the thread's own model line is used as before.
  expect(choose("thread:id:1", "brain")).toEqual({ provider: "magpie", model: "auto/gpt-6.1-sol", thinking: "medium" });
  expect(stages).toHaveLength(1);
});
