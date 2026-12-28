// The mouth's hand-off tool (k-handoff-1), built only by `controller/turn.ts`, never registered.
// A test replaces the callback; the tool validates model arguments before changing intake's flag.

import type { Tool } from "@earendil-works/pi-ai";
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import type { TurnTools } from "./tool-runtime";

export function handOffTools(handOff: (note?: string) => void): TurnTools {
  const tool: Tool = {
    name: "hand_to_brain",
    description: "Gives the owner's words to your brain when this reply ends, with an optional note of at most 500 characters. Returns an accepted receipt.",
    parameters: { type: "object", properties: { note: { type: "string", maxLength: 500 } } },
  };
  return {
    offered: () => [tool],
    async run(call) {
      if (call.name !== tool.name) return { content: [{ type: "text", text: `Tool ${call.name} is not available` }], isError: true };
      let args: { note?: string };
      try {
        args = validateToolArguments(tool, call);
      } catch (error) {
        return { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], isError: true };
      }
      handOff(args.note);
      return { content: [{ type: "text", text: "accepted: your brain gets these words when this reply ends" }], isError: false, receipt: "accepted" };
    },
  };
}
