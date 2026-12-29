// Whether an owner message on voice was said to the agent (k-gate-1, section 2a "JEV decides whether the agent
// speaks"). JEV (`controller/judge.ts`) gets one fixed question, the last four lines with words and the agent's name; when
// it says "not said to the assistant" with a confidence of `SILENT_AT` or more, the agent stays silent and the brain
// sleeps. Every other answer, an error, the timeout and no endpoint leave the message to the mouth and its marks. JEV
// never wakes the brain. Two states of the conversation do, without asking JEV, because the owner most likely answers
// them and only the brain has the tool that settles them: a held command and an open task question.
// `controller.judge.model: "off"` makes no JEV call (k-jevoff-1). No code here reads the words.
//
// Caller: `wiring/controller.ts`, which passes the result to `coordinator/intake.ts` as its `judge`. A test passes a
// temp database and a scripted `ask`.

import type { SqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite";
import { hasHeldCommand } from "../agent/held-commands";
import { hasOpenQuestion } from "../agent/questions";
import { isGeminiDecisionModel, judge, JUDGE_NO_ENDPOINT, JUDGE_TIMEOUT, type JudgeAnswer, type JudgeInput, type JudgeLine } from "../controller/judge";
import { SAID_SQL } from "./heard";
import { readFloor, saidText, SILENT_MARKER, type Conv, type EventKind } from "./journal";
import type { JudgeAsked, JudgeDecision } from "./intake-types";

/** The least confidence at which `not_to_assistant` keeps the agent silent; measured with the question (k-gate-1). */
export const SILENT_AT = 0.5;
/** The lines of the conversation the judge reads before the message, and the characters of each. */
const LINES = 4;
const LINE_CUT = 300;
/** The white space a model may write before `[SILENT]`; SQLite's own `ltrim` takes only spaces off. */
const BLANKS = " \t\r\n";

export type JudgeReason = "judged" | "held" | "question" | "off" | "error" | "timeout" | "no_endpoint";

const reasonOf = (answer: JudgeAnswer): JudgeReason => {
  if (!("error" in answer)) return "judged";
  if (answer.error === JUDGE_NO_ENDPOINT) return "no_endpoint";
  return answer.error === JUDGE_TIMEOUT ? "timeout" : "error";
};

export type BrainJudgeDeps = {
  database: SqliteDatabase;
  /** The judge's model, read once for each message so the owner's change applies at once. */
  model(): string;
  /** The agent's name for the question, read for each one; absent or undefined: the question names nobody. */
  name?(): string | undefined;
  onStage(stage: string, fields?: Record<string, unknown>): void;
  /** Gemini API key for direct google/* decision models (k-geminidecision-1). */
  geminiKey?: string;
  /** The call to JEV; a test replaces it. */
  ask?(input: JudgeInput, model: string): Promise<JudgeAnswer>;
};

/** The `judge` of intake: whether the owner message `seq` was said to the agent, plus an optional voice tone. */
export function createBrainJudge(deps: BrainJudgeDeps) {
  const ask = deps.ask ?? ((input, model) => judge(input, { model, ...(deps.geminiKey === undefined ? {} : { geminiKey: deps.geminiKey }) }));
  const stage = (conv: Conv, seq: number, { silent, woken }: JudgeDecision, reason: JudgeReason, answer?: JudgeAnswer, model?: string) =>
    deps.onStage("judge", {
      conv, seq, silent, woken, reason, ...(answer === undefined ? {} : { ms: answer.ms, model }),
      ...(answer !== undefined && "error" in answer && reason === "error" ? { error: answer.error } : {}),
      ...(answer === undefined || "error" in answer ? {} : {
        choice: answer.choice,
        confidence: answer.confidence,
        ...(answer.tone === undefined ? {} : { tone: answer.tone.label, toneConfidence: answer.tone.confidence }),
      }),
    });

  /** The states in which the brain is woken with no question to JEV, in the rule's order. */
  async function wokenAlready(conv: Conv): Promise<JudgeReason | undefined> {
    if (await hasHeldCommand(deps.database, conv)) return "held";
    if (await hasOpenQuestion(deps.database, conv)) return "question";
    return undefined;
  }

  /**
   * The newest lines with words before the message, after the conversation's newest `reset` only (k-turnabort-1): what was
   * said before a reset is not what was just said. A `summary` compacts history and does not cut here, because the last
   * four lines are still the last lines said. The agent's silent rows are left out before the limit, so they push no line
   * out (k-gate-1).
   */
  async function linesBefore(conv: Conv, seq: number): Promise<JudgeLine[]> {
    const { reset } = await readFloor(deps.database, conv);
    const rows = await deps.database.all<{ kind: EventKind; payload: string }>(
      `SELECT kind, payload FROM (SELECT seq, kind, payload, ${SAID_SQL} AS said FROM ha_events
          WHERE conv = ? AND kind IN ('owner_said', 'agent_said') AND seq < ? AND seq > ?)
        WHERE said != '' AND NOT (kind = 'agent_said' AND (trim(said, ?) = '' OR instr(ltrim(said, ?), ?) = 1)) ORDER BY seq DESC LIMIT ?`,
      conv, seq, reset, BLANKS, BLANKS, SILENT_MARKER, LINES,
    );
    return rows.reverse().map((row): JudgeLine => ({
      who: row.kind === "owner_said" ? "owner" : "agent",
      text: saidText({ kind: row.kind, payload: JSON.parse(row.payload) as Record<string, unknown> }).slice(0, LINE_CUT),
    }));
  }

  async function decide(model: string, conv: Conv, seq: number, text: string, signal: AbortSignal, audio?: Int16Array): Promise<JudgeDecision> {
    const state = await wokenAlready(conv);
    if (state !== undefined || model === "off") {
      const decision = { silent: false, woken: state !== undefined };
      stage(conv, seq, decision, state ?? "off");
      return decision;
    }
    const lines = await linesBefore(conv, seq);
    const name = deps.name?.();
    const answer = await ask({ text, lines, signal, ...(audio === undefined ? {} : { audio }), ...(name === undefined ? {} : { name }) }, model);
    // A cut during the wait is the caller's: no decision was made, so no line says one was.
    if (signal.aborted) return { silent: false, woken: false };
    const answered = "error" in answer ? undefined : answer;
    const decision: JudgeDecision = {
      silent: answered?.choice === "not_to_assistant" && answered.confidence >= SILENT_AT,
      woken: false,
      ...(answered?.tone === undefined ? {} : { tone: answered.tone }),
    };
    stage(conv, seq, decision, reasonOf(answer), answer, model);
    return decision;
  }

  return (conv: Conv, seq: number, text: string, signal: AbortSignal, audio?: Int16Array): JudgeAsked => {
    // Read before any wait, so `hears`, the call and its log line are about one model.
    const model = deps.model();
    return { hears: isGeminiDecisionModel(model) && audio !== undefined && audio.length > 0, decision: decide(model, conv, seq, text, signal, audio) };
  };
}
