// The busy rules (k-coord-1, design K6): what an input does to a conversation, by the input, the
// conversation's medium and its state. The table is data and `decide` is a pure lookup, so the rule
// is read in one place. The voice rows are applied by `coordinator/intake.ts` from what the device
// channel reports of who speaks (k-voicebusy-1).
//
// Caller: `coordinator/intake.ts`; the test reads `BUSY_RULES` row by row.

/** What reached the conversation: the owner's words, a wake event, or a sound with no words. */
export type InputKind = "owner" | "wake" | "noise";
/** How the conversation reaches the owner; `self` is `none`, nobody hears it. */
export type Medium = "voice" | "text" | "none";
export type ConvState = "idle" | "replying" | "owner_speaking";
export type Action = "start" | "queue" | "cut_and_start" | "wait_idle" | "play_on";

/** One row of K6: `medium` undefined matches every medium. */
export type BusyRule = {
  input: InputKind;
  medium?: Medium;
  states: readonly ConvState[];
  action: Action;
};

export const BUSY_RULES: readonly BusyRule[] = [
  { input: "owner", states: ["idle"], action: "start" },
  { input: "owner", medium: "text", states: ["replying"], action: "queue" },
  { input: "owner", medium: "voice", states: ["replying"], action: "cut_and_start" },
  { input: "wake", states: ["idle"], action: "start" },
  { input: "wake", states: ["replying", "owner_speaking"], action: "wait_idle" },
  // Today's d-noise-1; in LiveKit this is the false-interruption setting, checked in B1.
  { input: "noise", medium: "voice", states: ["replying"], action: "play_on" },
];

export function decide(input: InputKind, medium: Medium, state: ConvState): Action {
  const rule = BUSY_RULES.find(
    (row) => row.input === input && (row.medium === undefined || row.medium === medium) && row.states.includes(state),
  );
  if (rule === undefined) throw new Error(`no busy rule for ${input} on ${medium} while ${state}`);
  return rule.action;
}
