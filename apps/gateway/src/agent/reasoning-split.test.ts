// The seam tests of the `reasoning_split` request option (s-think-2): a MiniMax chat-completions
// payload gains it, every other model and API is left alone, and the installed hook does the same.
import { expect, test } from "bun:test";
import { isMinimax, reasoningSplitExtension, splitReasoning } from "./reasoning-split";

const run = (model: { id: string; api: string }, payload: object) => {
  const registration = reasoningSplitExtension.hooks?.[0] as unknown as {
    handlers: { beforeProviderRequest: (request: unknown) => { payload: object } | undefined };
  };
  return registration.handlers.beforeProviderRequest({ model, payload });
};

test("isMinimax matches the model id case-insensitively", () => {
  expect(isMinimax("minimax-cn/MiniMax-M3")).toBe(true);
  expect(isMinimax("gpt-6.1-sol")).toBe(false);
});

test("splitReasoning rewrites only a MiniMax chat-completions payload", () => {
  // The shared rule both callers use: the payload gains `reasoning_split: true`, and another id or
  // another API returns undefined, which leaves the payload as it is.
  expect(splitReasoning({ id: "minimax-cn/MiniMax-M3", api: "openai-completions" }, { a: 1 })).toEqual({
    a: 1,
    reasoning_split: true,
  });
  expect(splitReasoning({ id: "gpt-6.1-sol", api: "openai-completions" }, { a: 1 })).toBeUndefined();
  expect(splitReasoning({ id: "MiniMax-M3", api: "anthropic-messages" }, { a: 1 })).toBeUndefined();
});

test("a MiniMax chat-completions request gets reasoning_split", () => {
  expect(run({ id: "minimax-cn/MiniMax-M3", api: "openai-completions" }, { a: 1 })).toEqual({
    payload: { a: 1, reasoning_split: true },
  });
});

test("other models and other APIs are left alone", () => {
  expect(run({ id: "gpt-6.1-sol", api: "openai-completions" }, { a: 1 })).toBeUndefined();
  expect(run({ id: "MiniMax-M3", api: "anthropic-messages" }, { a: 1 })).toBeUndefined();
});
