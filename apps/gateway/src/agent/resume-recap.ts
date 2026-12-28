// The resume recap (s-rec-1, i69): the text a restarted gateway sends the executor session it
// resumes, so the model knows what the task was doing when the process died — a real run showed a
// resumed session that had lost its tool results and gave up. A pure function over the task row
// and its stored events: no LLM, no clock read; every field is the row's or an event's own, and a
// field with no data behind it is omitted, never invented. Caller: `agent/recover.ts`.

import { redactInput } from "./approvals";
import { scanSecrets } from "./memory";

/** The fixed first line of every recap. */
const HEADER = "Resumed after a restart. Context:";

/** How many characters of a tool input, and of a tool result, the recap carries. */
const CUT = 200;

/** What the recap needs of the task row: its own words for the objective. */
/** `note` is the host sentence of a stopped task (s-prog-3): where it was stopped and to check the disk first. */
export type RecapTask = { objective?: string; note?: string };

/** One `ha_task_events` row as stored; `payload` is the recorded event's JSON. */
export type RecapEvent = { kind: string; payload: string; created_at: number };

const two = (value: number) => `${value}`.padStart(2, "0");

/** The absolute local wall-clock reading of an epoch: the owner's clock, as the memory notes use it. */
const localTime = (epochMs: number): string => {
  const at = new Date(epochMs);
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}`;
};

/** The recorded event inside one row, as this recap reads it. */
const payloadOf = (event: RecapEvent): Record<string, unknown> =>
  JSON.parse(event.payload) as Record<string, unknown>;

/** The last event of one kind, in the order the events were recorded. */
const lastOf = (history: RecapEvent[], kind: string): RecapEvent | undefined =>
  [...history].reverse().find((event) => event.kind === kind);

/**
 * The recap: the header, then one line per field the row and the history still have — the
 * objective, the last tool call with a short input, the first `CUT` characters of the last tool
 * result (a secret-bearing result is omitted, the memory notes' own rule), the owner's last three
 * words-lines (the task's steer texts), and the absolute local time of the last stored event.
 */
export function resumeRecap(task: RecapTask, history: RecapEvent[]): string {
  const lines = [HEADER];
  if (task.objective) lines.push(`Objective: ${task.objective}`);

  const toolUse = lastOf(history, "tool_use");
  if (toolUse !== undefined) {
    const { tool, input } = payloadOf(toolUse);
    if (typeof tool === "string") {
      const text = input === undefined ? undefined : redactInput(input);
      const shortInput = text === undefined || scanSecrets(text) !== undefined ? "" : ` ${text.slice(0, CUT)}`;
      lines.push(`Last tool call: ${tool}${shortInput}`);
    }
  }

  const toolResult = lastOf(history, "tool_result");
  const resultText = toolResult === undefined ? undefined : payloadOf(toolResult).text;
  if (typeof resultText === "string" && resultText !== "") {
    // Scan before cutting: the cutoff must not hide the end of a key from the scanner.
    if (scanSecrets(resultText) === undefined) lines.push(`Last tool result: ${resultText.slice(0, CUT)}`);
  }

  const words = history
    .filter((event) => event.kind === "steer")
    .map((event) => payloadOf(event).text)
    .filter((text): text is string => typeof text === "string" && text !== "")
    .slice(-3);
  if (words.length > 0) {
    lines.push(`Owner's words:`, ...words.map((text) => `- ${JSON.stringify(text)}`));
  }

  const last = history[history.length - 1];
  if (last !== undefined) lines.push(`Stopped at ${localTime(last.created_at)}.`);

  if (task.note) lines.push(task.note);

  return lines.join("\n");
}
