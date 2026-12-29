// The host card prints each channel's own live state, and a channel that appears after start
// re-configures the card on the next refresh.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRegistry, MemoryStorage } from "@earendil-works/pi-durable";
import { modelRig } from "../../test/model-fixture";
import { config } from "../config";
import { TELEGRAM_FRESH_MS } from "../ops/health";
import { COMMAND_MENU, pageCard, telegramCard } from "../../test/fixtures/channels";
import { setup } from "./conversation-fixture";
import { openConversation } from "./conversation";
import { buildHomeCard, buildMouthCard, startPersona, type HomeCardDeps } from "./home-card";

const NOW = 10_000_000;
const PAGE_NOTES = [
  "On the voice page the owner hears a short tone when their words are taken, then your words as you write them, one sentence at a time.",
  "The owner can speak while you speak; your speech then stops where it stood, and the next turn shows the part they heard.",
  "Your turns on the page do not wait for tasks: a task you start runs beside the conversation, and its result comes back to you as an event.",
];
type Channel = Parameters<typeof telegramCard>[0];
const channel = (lastSuccess: number | undefined): Channel => ({ telegram: {} as never, lastSuccess: () => lastSuccess });
const SPEECH = "Speech: test line.";
const deps = (over: Partial<HomeCardDeps> = {}): HomeCardDeps => ({
  channels: () => [pageCard(() => false), telegramCard(channel(undefined), () => NOW)],
  health: undefined,
  choice: modelRig().choice,
  config,
  ...over,
});
const probe = (status: "ok" | "failed" | "unknown") => ({ last: () => [{ name: "sqlite", status: "ok" as const }, { name: "executor", status }] });

test("the host card prints each channel's own state line and notes, unchanged for all four Telegram states", () => {
  const states: [Channel, string][] = [
    [undefined, "not configured"],
    [channel(undefined), "configured, unconfirmed"],
    [channel(NOW - TELEGRAM_FRESH_MS), "ok"],
    [channel(NOW - TELEGRAM_FRESH_MS - 1), "failed"],
  ];
  for (const [live, state] of states) {
    const built = buildHomeCard(deps({ channels: () => [pageCard(() => false), telegramCard(live, () => NOW)] }));
    expect(built.text).toBe([
      "## Host card (live state, built by the host)",
      "Channels:",
      "- Voice web page: not open.",
      `- Telegram: ${state}.`,
      "Task executor: unknown.",
      `Default task model: ${deps().choice.task()}.`,
      ...PAGE_NOTES,
      "Telegram commands (answered by the host, not by you):",
      ...COMMAND_MENU.map((entry) => `- /${entry.command}: ${entry.description}`),
      `Quiet hours: ${config.quietHours.start}-${config.quietHours.end} (${config.quietHours.timeZone}).`,
      `Caps: task ${config.caps.taskMinutes} minutes.`,
      "Facts about the host come from this card and tool results; a remembered lesson never overrides them.",
    ].join("\n"));
    expect(built.summary).toEqual({
      channels: ["Voice web page: not open", `Telegram: ${state}`],
      executor: "unknown",
      model: deps().choice.task(),
    });
  }
});

test("the page's card states how the agent's words reach the owner, exactly once", () => {
  expect(pageCard(() => false).notes).toEqual(PAGE_NOTES);
  const built = buildHomeCard(deps());
  for (const note of PAGE_NOTES) {
    expect(built.text.split("\n").filter((line) => line === note)).toHaveLength(1);
  }
});

test("a mouth turn's card is its own channel's notes and the quiet hours, with no task fact (k-mouthroute-1)", () => {
  // Purpose: prove the mouth reads the live facts of the channel it speaks in, never another channel's, and only the quiet hours when that channel is not there.
  const cards = { page: () => pageCard(() => false), device: () => ({ name: "Board", state: "in its room", notes: ["Board facts.", "More."] }) };
  const quiet = `Quiet hours: ${config.quietHours.start}-${config.quietHours.end} (${config.quietHours.timeZone}).`;
  expect(buildMouthCard("page", { config, cards })).toBe([...PAGE_NOTES, quiet].join("\n"));
  expect(buildMouthCard("device", { config, cards })).toBe(["Board facts.", "More.", quiet].join("\n"));
  expect(buildMouthCard("device", { config, cards: { page: cards.page } })).toBe(quiet);
});

test("a third channel supplies its own state line under Channels and notes after the model", () => {
  const cards = deps().channels();
  const third = { name: "Test chat", state: "connected", notes: ["Test chat facts."] };
  const built = buildHomeCard(deps({ channels: () => [...cards, third] }));
  const lines = built.text.split("\n");
  expect(lines.slice(1, 7)).toEqual([
    "Channels:",
    "- Voice web page: not open.",
    "- Telegram: configured, unconfirmed.",
    "- Test chat: connected.",
    "Task executor: unknown.",
    `Default task model: ${deps().choice.task()}.`,
  ]);
  expect(lines.indexOf(third.notes[0]!)).toBeGreaterThan(lines.indexOf(cards[1]!.notes.at(-1)!));
  expect(lines[lines.indexOf(third.notes[0]!) + 1]).toStartWith("Quiet hours:");
  expect(built.summary.channels).toEqual(["Voice web page: not open", "Telegram: configured, unconfirmed", "Test chat: connected"]);
});

test("the card names the three executor states; no health or no round is unknown", () => {
  const text = (health: HomeCardDeps["health"]) => buildHomeCard(deps({ health })).text;
  expect(text(probe("ok"))).toContain("Task executor: reachable.");
  expect(text(probe("failed"))).toContain("Task executor: failed.");
  expect(text(probe("unknown"))).toContain("Task executor: unknown.");
  expect(text(undefined)).toContain("Task executor: unknown.");
  expect(text({ last: () => undefined })).toContain("Task executor: unknown.");
  expect(text({ last: () => [{ name: "sqlite", status: "ok" }] })).toContain("Task executor: unknown.");
});

test("the card carries the commands, limits and model, and says fixed for a non-pi executor", () => {
  const rig = modelRig();
  const text = buildHomeCard(deps({ choice: rig.choice })).text;
  for (const entry of COMMAND_MENU) expect(text).toContain(`/${entry.command}: ${entry.description}`);
  const { start, end, timeZone } = config.quietHours;
  expect(text).toContain(`Quiet hours: ${start}-${end} (${timeZone}).`);
  expect(text.split("\n").filter((line) => line.startsWith("- /")).length).toBe(COMMAND_MENU.length);
  expect(text).toContain(`Caps: task ${config.caps.taskMinutes} minutes.`);
  expect(text).toContain(`Default task model: ${rig.choice.task()}.`);
  const fixed = modelRig("claude").choice;
  expect(buildHomeCard(deps({ choice: fixed })).text).toContain("fixed by the claude executor");
});

const rigFor = async () => {
  const root = mkdtempSync(join(tmpdir(), "homeagent-card-"));
  const personaDir = join(root, "persona");
  const { models, agent } = setup();
  const conversation = await openConversation({ storage: new MemoryStorage(), models, registry: createRegistry(), agent });
  const rig = modelRig();
  const refresh = await startPersona({
    ...deps({ choice: rig.choice }),
    speech: () => SPEECH,
    personaDir,
    conversation,
    logStage: () => {},
  });
  return { root, personaDir, conversation, rig, refresh };
};

test("a card sits in the conversation instructions; a task-model switch changes it on the next turn", async () => {
  const { root, conversation, rig, refresh } = await rigFor();
  try {
    // The first call is the configure (d-cardfirst-1): nothing is configured before it.
    await refresh();
    const before = await conversation.instructions();
    expect(before).toContain(`Default task model: ${rig.choice.task()}.`);
    await refresh();
    expect(await conversation.instructions()).toBe(before);
    const other = rig.choice.taskChoices().find((model) => model !== rig.choice.task())!;
    expect(rig.choice.switchTask(other)).toBe("switched");
    await refresh();
    const after = await conversation.instructions();
    expect(after).not.toBe(before);
    expect(after).toContain(`Default task model: ${other}.`);
    await conversation.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("startPersona configures nothing until its first call, which carries the card of the existing channels", async () => {
  // The holder is empty at start (run.ts builds the channel later) and filled before the returned
  // function is called: the only configure must carry the confirmed state, never a start-time false
  // one, and a later call with nothing changed configures nothing.
  const root = mkdtempSync(join(tmpdir(), "homeagent-card-order-"));
  const calls: string[] = [];
  let live: Channel | undefined;
  try {
    const refresh = await startPersona({
      ...deps({ channels: () => [pageCard(() => false), telegramCard(live, () => NOW)] }),
      speech: () => SPEECH,
      personaDir: join(root, "persona"),
      conversation: {
        configure: async (instructions: string) => {
          calls.push(instructions);
        },
      },
      logStage: () => {},
    });
    expect(calls).toHaveLength(0);
    live = channel(undefined);
    await refresh();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("Telegram: configured, unconfirmed.");
    expect(calls[0]).not.toContain("not configured");
    await refresh();
    expect(calls).toHaveLength(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a SOUL.md edit re-configures and keeps the card", async () => {
  const { root, personaDir, conversation, rig, refresh } = await rigFor();
  try {
    writeFileSync(join(personaDir, "SOUL.md"), "# SOUL\n\nbe very direct\n");
    await refresh();
    const text = (await conversation.instructions()) ?? "";
    expect(text).toContain("be very direct");
    expect(text).toContain(`Default task model: ${rig.choice.task()}.`);
    expect(text.indexOf("Host card")).toBeLessThan(text.indexOf("be very direct"));
    await conversation.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the card carries no Speech line (k-speechfacts-1)", () => {
  // Purpose: the speech engine's facts are a fact of a spoken turn, so the card omits them; the old
  // path's conversation serves voice only, so its card ends with the speech line.
  const lines = buildHomeCard(deps()).text.split("\n");
  expect(lines.some((line) => line.startsWith("Speech:"))).toBe(false);
  const quiet = lines.findIndex((line) => line.startsWith("Quiet hours:"));
  expect(quiet).toBeGreaterThan(lines.indexOf(PAGE_NOTES.at(-1)!));
  expect(lines[quiet - 1]).toStartWith("- /");
});

test("startPersona configures the card followed by the speech line (k-speechfacts-1)", async () => {
  // Purpose: proves the old path's persona, which serves voice only, still ends its card with the speech line from its speech dep.
  const root = mkdtempSync(join(tmpdir(), "homeagent-card-speech-"));
  const calls: string[] = [];
  try {
    const refresh = await startPersona({
      ...deps(),
      speech: () => SPEECH,
      personaDir: join(root, "persona"),
      conversation: { configure: async (instructions: string) => { calls.push(instructions); } },
      logStage: () => {},
    });
    await refresh();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain(
      "Facts about the host come from this card and tool results; a remembered lesson never overrides them.\nSpeech: test line.",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
