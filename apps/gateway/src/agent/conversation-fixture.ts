// Fixtures shared by the conversation tests (`conversation.test.ts`, `conversation-stream.test.ts`,
// `conversation-entries.test.ts`): a faux model, a delta collector, the rotation knobs and the tool
// call shims.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import type { ToolExecutionApi, ToolExecutionResult, ToolPark } from "@earendil-works/pi-durable";
import type { TurnEnd, TurnStream } from "./conversation-stream";

export const setup = (tokensPerSecond?: number) => {
  const faux = fauxProvider({ tokensPerSecond });
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  return {
    faux,
    models,
    agent: { model: { provider: model.provider, modelId: model.id } },
  };
};

export const collect = async (stream: AsyncIterable<string>) => {
  let text = "";
  for await (const delta of stream) text += delta;
  return text;
};

export const context = BACKGROUND_CONTEXT;
// Only callId is read by the tools; the rest of the API belongs to the Harness.
export const api = (callId: string) => ({ callId }) as unknown as ToolExecutionApi;

export const outputText = (result: ToolExecutionResult | ToolPark) => {
  if (result.kind !== undefined) throw new Error(`Expected a tool result, got a ${result.kind} park`);
  return (result.output ?? []).flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
};

/** A long first turn, so the estimate is over the limit and the short turns after it are under. */
export const longTurn = `${"the build needs fixing. ".repeat(20)}done`;
/** Limit above the handoff and a short turn, far below the long first turn. */
export const smallLimit = 120;

export const rotationOf = (softLimitTokens: number, handoffNote?: () => Promise<string>) => ({
  rotation: { softLimitTokens, ...(handoffNote === undefined ? {} : { handoffNote }) },
});

/**
 * A fake `Conversation` reply: the given deltas as a `TurnStream`. As the real one, `ended` says
 * `done` once the deltas are read to the end and `unanswered` (`model_error`) when reading throws.
 */
export const turnStream = (source: AsyncIterable<string>): TurnStream => {
  let settle: (value: TurnEnd) => void = () => undefined;
  const ended = new Promise<TurnEnd>((resolve) => {
    settle = resolve;
  });
  return {
    ended,
    async *[Symbol.asyncIterator]() {
      try {
        yield* source;
      } catch (error) {
        settle({ status: "unanswered", reason: "model_error" });
        throw error;
      }
      settle({ status: "done" });
    },
  };
};
