// Whether an owner message on voice wakes the brain (k-jev-1, k-jevoff-1, section 2a "The mouth and
// the brain"). The mouth always answers; JEV (`controller/judge.ts`) can only wake the brain, never
// keep it asleep by itself, because the mouth may hand the words to it (its `[BRAIN]` mark,
// k-mouthroute-1). Two states of the conversation wake the brain without asking JEV, because the tool
// that settles them only the brain has: a held command and an open task question. An owner answering
// the brain's own words is read by JEV, which gets the last four lines, and by the mouth, which can
// hand them on; the brain speaking last is not such a state, because on voice it always speaks last
// (k-wakestate-1). `controller.judge.model: "off"` makes no JEV call (k-jevoff-1), and a missing
// magpie endpoint is no wake either: the brain then wakes only by those states or the mouth's
// hand-off. An error or a timeout of JEV still wakes the brain.
//
// Caller: `run.ts`, which passes the result to `coordinator/intake.ts` as its `judge`. A test passes a
// temp database and a scripted `ask`.

import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { hasHeldCommand } from "../agent/held-commands";
import { hasOpenQuestion } from "../agent/questions";
import { judge, JUDGE_NO_ENDPOINT, JUDGE_TIMEOUT, type JudgeAnswer, type JudgeLine } from "../controller/judge";
import { SAID_SQL } from "./heard";
import { readFloor, saidText, type Conv, type EventKind } from "./journal";
import type { JudgeDecision } from "./intake";

export type { JudgeDecision };

/** The least confidence at which `fast` or `clarify` keeps the brain asleep. */
export const CONFIDENT = 0.8;
/** The lines of the conversation the judge reads before the message, and the characters of each. */
const LINES = 4;
const LINE_CUT = 300;

export type WakeReason = "judged" | "held" | "question" | "off" | "error" | "timeout" | "no_endpoint";

/** The rule on JEV's answer: only a confident `fast` or `clarify`, or no endpoint at all, leaves the brain asleep. */
export function wakesBrain(answer: JudgeAnswer): { woken: boolean; reason: WakeReason } {
  if ("error" in answer) {
    // No endpoint is no JEV at all (k-jevoff-1): the wake stays with the state rules and the hand-off.
    if (answer.error === JUDGE_NO_ENDPOINT) return { woken: false, reason: "no_endpoint" };
    return { woken: true, reason: answer.error === JUDGE_TIMEOUT ? "timeout" : "error" };
  }
  return { woken: !((answer.choice === "fast" || answer.choice === "clarify") && answer.confidence >= CONFIDENT), reason: "judged" };
}

export type BrainJudgeDeps = {
  database: SqliteDatabase;
  /** The judge's model, read at each message so the owner's change applies at once. */
  model(): string;
  onStage(stage: string, fields?: Record<string, unknown>): void;
  /** Gemini API key for direct google/* decision models (k-geminidecision-1). */
  geminiKey?: string;
  /** The call to JEV; a test replaces it. */
  ask?(input: { text: string; lines: JudgeLine[]; signal: AbortSignal; audio?: Int16Array }, model: string): Promise<JudgeAnswer>;
};

/** The `judge` of intake: whether the brain is woken for the owner message `seq`, plus an optional voice tone. */
export function createBrainJudge(deps: BrainJudgeDeps) {
  const ask = deps.ask ?? ((input, model) => judge(input, { model, ...(deps.geminiKey === undefined ? {} : { geminiKey: deps.geminiKey }) }));
  const stage = (conv: Conv, seq: number, woken: boolean, reason: WakeReason, answer?: JudgeAnswer, model?: string) =>
    deps.onStage("judge", {
      conv, seq, woken, reason, ...(answer === undefined ? {} : { ms: answer.ms, model }),
      ...(answer !== undefined && "error" in answer && reason === "error" ? { error: answer.error } : {}),
      ...(answer === undefined || "error" in answer ? {} : {
        choice: answer.choice,
        confidence: answer.confidence,
        ...(answer.tone === undefined ? {} : { tone: answer.tone.label, toneConfidence: answer.tone.confidence }),
      }),
    });

  /** The states in which the brain is woken with no question to JEV, in the rule's order. */
  async function wokenAlready(conv: Conv): Promise<WakeReason | undefined> {
    if (await hasHeldCommand(deps.database, conv)) return "held";
    if (await hasOpenQuestion(deps.database, conv)) return "question";
    return undefined;
  }

  return async (conv: Conv, seq: number, text: string, signal: AbortSignal, audio?: Int16Array): Promise<JudgeDecision> => {
    const reason = await wokenAlready(conv);
    if (reason !== undefined) {
      stage(conv, seq, true, reason);
      return { woken: true };
    }
    // "off" (k-jevoff-1): no JEV call; the wake stays with the state rules above and the mouth's hand-off.
    const model = deps.model();
    if (model === "off") {
      stage(conv, seq, false, "off");
      return { woken: false };
    }
    // The lines after the conversation's newest `reset` only (k-turnabort-1): what was said before a
    // reset is not what was just said. A `summary` compacts history and does not cut here, because the
    // last four lines are still the last lines said.
    const { reset } = await readFloor(deps.database, conv);
    const rows = await deps.database.all<{ kind: EventKind; payload: string }>(
      `SELECT kind, payload FROM ha_events WHERE conv = ? AND kind IN ('owner_said', 'agent_said') AND seq < ? AND seq > ? AND ${SAID_SQL} != '' ORDER BY seq DESC LIMIT ?`,
      conv, seq, reset, LINES,
    );
    const lines = rows.reverse().map((row): JudgeLine => ({
      who: row.kind === "owner_said" ? "owner" : "agent",
      text: saidText({ kind: row.kind, payload: JSON.parse(row.payload) as Record<string, unknown> }).slice(0, LINE_CUT),
    }));
    const answer = await ask({ text, lines, signal, ...(audio === undefined ? {} : { audio }) }, model);
    // A cut during the wait is the caller's: no decision was made, so no line says one was.
    if (signal.aborted) return { woken: true };
    const decided = wakesBrain(answer);
    stage(conv, seq, decided.woken, decided.reason, answer, model);
    const tone = "error" in answer ? undefined : answer.tone;
    return { woken: decided.woken, ...(tone === undefined ? {} : { tone }) };
  };
}
