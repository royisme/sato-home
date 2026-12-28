// The agent's own wait lines (k-filler-1): short lines the agent writes for itself with the
// `set_wait_lines` controller tool, and the host speaks one at random when a spoken reply has not
// started within the configured wait (`voice.waitLineMs`). The host decides only when one is
// spoken, never which or what it says: no prompt, persona file or seed names or fills the file, it
// starts no persona reload (`personaSignature` reads only PERSONA_FILES), and memory search never
// lists it. Callers: agent/tools.ts (the tool) and voice-loop.ts (the picker).

import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { arr, obj, str } from "@earendil-works/pi-schema";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { personaDirOf } from "./layout";
import { config } from "../config";

const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });

/** The agent's wait lines, one per line, inside the live persona directory. */
export const waitLinesFile = (personaDir: string) => join(personaDir, "wait-lines.md");

/**
 * The end marks of `splitSentences` (voice/speakable.ts). A line without one is not a
 * finished sentence, so the sentence chain would hold it and merge it into the reply's first
 * sentence; it gets a `。` instead. Must not treat ellipses (`…` or `...`) as sentence ends.
 */
const ENDED = /[。！？!?]$|(?<!\.)\.$/;

/**
 * One random non-empty line of the agent's, as a finished sentence, or undefined when the file is
 * missing or empty: nothing is spoken. Read when the wait fires, so a line the agent just wrote
 * applies without a restart.
 */
export function pickWaitLine(personaDir: string): string | undefined {
  const file = waitLinesFile(personaDir);
  if (statSync(file, { throwIfNoEntry: false }) === undefined) return undefined;
  const lines = readFileSync(file, "utf8").split("\n").map((line) => line.trim()).filter((line) => line !== "");
  if (lines.length === 0) return undefined;
  const line = lines[Math.floor(Math.random() * lines.length)]!;
  return ENDED.test(line) ? line : `${line}。`;
}

/** One random wait line of the agent's from the live persona directory (`run.ts` owns its setup). */
export const pickPersonaWaitLine = () => pickWaitLine(personaDirOf(config.workspace.root));

/** `personaDir` is read at call time, as `host.memory` is: a test that builds the tools alone passes none. */
export function createWaitLinesTools(personaDir: () => string | undefined) {
  const setWaitLines = defineTool({
    name: "set_wait_lines",
    description:
      "Set your own short wait lines, at most 20, each at most 40 characters: when your spoken reply has not started within a short wait, the host may speak one of them, picked at random, ahead of your reply; write them in your own voice. An empty list clears them.",
    parameters: obj({ lines: arr(str({ minLength: 1, maxLength: 40 }), { maxItems: 20 }) }),
    execute: async (args) => {
      const dir = personaDir();
      if (dir === undefined) return text("Wait lines are not available here.");
      // The whole file is the agent's current list: one write replaces it, so an empty list clears it.
      writeFileSync(waitLinesFile(dir), args.lines.length === 0 ? "" : `${args.lines.join("\n")}\n`);
      return text(args.lines.length === 0 ? "cleared" : `written: ${args.lines.length} wait lines`);
    },
  });

  return [setWaitLines] as const satisfies readonly ToolRegistration[];
}
