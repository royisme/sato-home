import type { Repaired } from "./store";

/** The owner turn's one-line note, so the controller knows it can inspect and fix the files. */
export const repairNote = (repaired: Repaired): string =>
  `[config] repaired at start (${repaired.issue}) from ${repaired.from}; broken file kept at ${repaired.path}; inspect ~/.homeagent and fix it if needed`;
