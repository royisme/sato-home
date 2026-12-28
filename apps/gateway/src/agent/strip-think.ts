// The provider returns reasoning inside the text as `<think>...</think>`; the owner must never
// see it, and the stored history must not carry it back into the next request (s-think-1).
import { GenerationTask, defineExtension, hook } from "@earendil-works/pi-durable";

const THINK_SPAN = /<think>[\s\S]*?<\/think>/;

/** Removes every `<think>` span from a text and trims it. */
export const stripThink = (text: string): string => text.replace(/<think>[\s\S]*?<\/think>/g, "").trim();

/**
 * Pi Durable hands `afterResponse` the assistant message by reference before it is appended, so
 * mutating its text blocks changes what is stored and replayed.
 */
export const stripThinkExtension = defineExtension({
  name: "homeagent-strip-think",
  hooks: [
    hook(GenerationTask, {
      afterResponse: (message) => {
        const kept = message.content.filter((block) => {
          if (block.type !== "text" || !THINK_SPAN.test(block.text)) return true;
          block.text = stripThink(block.text);
          return block.text !== "";
        });
        message.content.splice(0, message.content.length, ...kept);
      },
    }),
  ],
});
