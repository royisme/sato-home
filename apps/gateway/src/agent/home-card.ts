// The home card (s-home-1b): a short model-facing English card of what the host is right now,
// built only from held state (no probe, no fetch, no timestamp) so it can be compared every turn.
// On the old path the card sits between HOST_PREFIX and the persona; a controller turn carries it as the first part of the turn's facts (k-stableprefix-1).
// A mouth turn carries only its own channel's notes and the quiet hours (`buildMouthCard`, k-mouthroute-1).
// A controller turn gets the speech engine's line as a fact of a turn whose reply is spoken, not on the card (k-speechfacts-1).
//
// Callers: `run.ts` through `startPersona` (the old path) and the controller turn's `card`. Reads each channel's own card, the model holder
// and the health's latest round; none of them is written here.

import type { config as appConfig } from "../config";
import type { ExecutorKind } from "../executor";
import type { ProbeResult } from "../ops/health";
import type { ChannelCard } from "../channels/channel-tools";
import { buildInstructions, createPersonaRefresher, ensurePersona, PERSONA_TEMPLATE_DIR } from "./persona";
import { createStageLog } from "../ops/log";

export type ExecutorState = "reachable" | "failed" | "unknown";

export type HomeCardDeps = {
  /** Each channel's own live facts, in the order they appear on the card (k-chan-2). */
  channels(): ChannelCard[];
  /** Supervised health only; undefined without it. */
  health: { last(): ProbeResult[] | undefined } | undefined;
  choice: { task(): string; taskKind(): ExecutorKind };
  config: Pick<typeof appConfig, "quietHours" | "caps">;
};

/** The facts the `home_card` stage logs: names and numbers only. */
export type CardSummary = { channels: string[]; executor: ExecutorState; model: string };

const RULE =
  "Facts about the host come from this card and tool results; a remembered lesson never overrides them.";

export function executorState(health: HomeCardDeps["health"]): ExecutorState {
  const status = health?.last()?.find((probe) => probe.name === "executor")?.status;
  return status === "ok" ? "reachable" : status === "failed" ? "failed" : "unknown";
}

const quietLine = ({ start, end, timeZone }: HomeCardDeps["config"]["quietHours"]): string => `Quiet hours: ${start}-${end} (${timeZone}).`;

/** The card text and the facts behind it. Sync, no I/O. */
export function buildHomeCard(deps: HomeCardDeps): { text: string; summary: CardSummary } {
  const cards = deps.channels();
  const channels = cards.map((card) => `${card.name}: ${card.state}`);
  const executor = executorState(deps.health);
  const kind = deps.choice.taskKind();
  const model = kind === "pi" ? deps.choice.task() : `fixed by the ${kind} executor`;
  const { quietHours, caps } = deps.config;
  const text = [
    "## Host card (live state, built by the host)",
    "Channels:",
    ...channels.map((channel) => `- ${channel}.`),
    `Task executor: ${executor}.`,
    `Default task model: ${model}.`,
    ...cards.flatMap((card) => card.notes),
    quietLine(quietHours),
    `Caps: task ${caps.taskMinutes} minutes.`,
    RULE,
  ].join("\n");
  return { text, summary: { channels, executor, model } };
}

/** The card of a mouth turn (k-mouthroute-1): the live facts of the channel it speaks in and the quiet hours; the mouth can use no other channel's facts and no task fact of the whole card. `cards` gives each conversation its own channel's card. */
export const buildMouthCard = (conv: string, deps: Pick<HomeCardDeps, "config"> & { cards: Partial<Record<string, () => ChannelCard>> }): string =>
  [...(deps.cards[conv]?.().notes ?? []), quietLine(deps.config.quietHours)].join("\n");

export type StartPersonaOptions = HomeCardDeps & {
  personaDir: string;
  conversation: { configure(instructions: string): Promise<void> };
  /** The old path's conversation serves voice only, so its card ends with the speech line (k-speechfacts-1). */
  speech(): string;
  /** The run's own stage log: `persona_created`, `persona_copy_failed`, `persona_failed`. */
  logStage(stage: string, fields?: Record<string, unknown>): void;
};

/**
 * Moved out of run.ts: copy the persona template at once, and return the per-turn refresher. The
 * first call configures the instructions (with the card) and creates the refresher, because the
 * channels exist only by then (d-cardfirst-1); each configure that carries a card logs one
 * `home_card` stage. A missing or unreadable persona never keeps the server from starting.
 */
export async function startPersona(options: StartPersonaOptions): Promise<() => Promise<void>> {
  const personaLog = createStageLog("agent/persona.ts");
  const cardLog = createStageLog("agent/home-card.ts");
  const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
  let latest: { summary: CardSummary; length: number } | undefined;
  const card = (): string => {
    const built = buildHomeCard(options);
    const text = `${built.text}\n${options.speech()}`;
    latest = { summary: built.summary, length: text.length };
    return text;
  };
  const configure = async (instructions: string): Promise<void> => {
    await options.conversation.configure(instructions);
    if (latest !== undefined) cardLog("home_card", { ...latest.summary, length: latest.length });
  };
  try {
    for (const name of ensurePersona(options.personaDir, PERSONA_TEMPLATE_DIR, personaLog)) {
      options.logStage("persona_created", { name });
    }
  } catch (error) {
    options.logStage("persona_copy_failed", { message: message(error) });
  }
  let refresher: (() => Promise<void>) | undefined;
  return async () => {
    if (refresher !== undefined) return refresher();
    try {
      await configure(buildInstructions(options.personaDir, personaLog, card()));
    } catch (error) {
      options.logStage("persona_failed", { message: message(error) });
    }
    // Per turn the check is one stat per loaded file plus the card text, so an edited SOUL.md or a
    // changed state applies without a restart.
    refresher = createPersonaRefresher({
      personaDir: options.personaDir,
      configure,
      onStage: personaLog,
      card: () => card(),
    });
    return refresher();
  };
}
