// MiniMax writes its thinking into the content as `<think>` unless `reasoning_split` is set; with it
// the thinking comes back in `reasoning_details`, which pi-ai stores as a thinking block (s-think-2).
// The controller turn calls `splitReasoning` through pi-ai's `onPayload`; the extension below serves the
// old conversation path, which installs it as a pi-durable hook (`agent/conversation.ts`).
import { GenerationTask, defineExtension, hook } from "@earendil-works/pi-durable";

export const isMinimax = (modelId: string): boolean => /minimax/i.test(modelId);

/** A MiniMax chat-completions payload gains `reasoning_split: true`; any other model is left alone. */
export const splitReasoning = (model: { id: string; api: string }, payload: unknown): object | undefined => {
  if (model.api !== "openai-completions" || !isMinimax(model.id)) return undefined;
  return { ...(payload as object), reasoning_split: true };
};

export const reasoningSplitExtension = defineExtension({
  name: "homeagent-reasoning-split",
  hooks: [
    hook(GenerationTask, {
      beforeProviderRequest: ({ model, payload }) => {
        const split = splitReasoning(model, payload);
        return split === undefined ? undefined : { payload: split };
      },
    }),
  ],
});
