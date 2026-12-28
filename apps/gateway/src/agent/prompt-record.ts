// Observe the provider body without replacing it or changing the assembled prompt.
import { GenerationTask, defineExtension, hook } from "@earendil-works/pi-durable";
import type { Content, GenerateContentParameters } from "@google/genai";
import { homeDir } from "../config/store";
import { recordPrompt } from "../ops/prompt-record";

type Parsed = { system: string; tools: { name: string; description: string; schema: unknown }[]; input: string; historyCount: number };

/** Google: the live controller. pi-ai builds a string systemInstruction and a Content[]. */
const fromGoogle = (payload: unknown): Parsed => {
  const request = payload as GenerateContentParameters;
  const messages = request.contents as Content[];
  const latest = messages.findLastIndex((message) => message.role === "user" &&
    message.parts?.some((part) => part.functionResponse === undefined));
  return {
    system: request.config?.systemInstruction as string ?? "",
    tools: (request.config?.tools ?? []).flatMap((tool) =>
      "functionDeclarations" in tool ? (tool.functionDeclarations ?? []).map((fn) => ({
        name: fn.name!, description: fn.description ?? "", schema: fn.parametersJsonSchema ?? fn.parameters ?? {},
      })) : [],
    ),
    input: latest < 0 ? "" : (messages[latest]!.parts ?? []).map((part) => part.text ?? JSON.stringify(part)).join("\n"),
    historyCount: latest < 0 ? messages.length : latest,
  };
};

type ChatMessage = { role: string; content?: string | { type: string; text?: string }[] | null };
type ChatRequest = { messages?: ChatMessage[]; tools?: { function?: { name: string; description?: string; parameters?: unknown } }[] };
const textOf = (content: ChatMessage["content"]) =>
  typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? JSON.stringify(part)).join("\n");

/** OpenAI chat completions: magpie, which serves controller.strong (the agent's own turns). */
const fromChat = (payload: unknown): Parsed => {
  const request = payload as ChatRequest;
  const messages = request.messages ?? [];
  const system = messages.filter((message) => message.role === "system" || message.role === "developer");
  const rest = messages.filter((message) => !system.includes(message));
  const latest = rest.findLastIndex((message) => message.role === "user");
  return {
    system: system.map((message) => textOf(message.content)).join("\n\n"),
    tools: (request.tools ?? []).flatMap((tool) => tool.function === undefined ? [] : [{
      name: tool.function.name, description: tool.function.description ?? "", schema: tool.function.parameters ?? {},
    }]),
    input: latest < 0 ? "" : textOf(rest[latest]!.content),
    historyCount: latest < 0 ? rest.length : latest,
  };
};

const PARSERS: Record<string, (payload: unknown) => Parsed> = {
  "google-generative-ai": fromGoogle,
  "openai-completions": fromChat,
};

/**
 * The configured controller APIs are read in full; any other API exposes only its request size.
 * Every request through the registry is the owner conversation's (k-self-1: the fork lane is gone).
 */
export function createPromptRecordExtension(dir: string = homeDir()) {
  return defineExtension({
    name: "homeagent-prompt-record",
    hooks: [hook(GenerationTask, {
      beforeProviderRequest: ({ model, payload }) => {
        const base = { kind: "owner", model: `${model.provider}/${model.id}` };
        // A payload of an unexpected shape is recorded by size; the request itself never fails here.
        let parsed: Parsed | undefined;
        try {
          parsed = PARSERS[model.api]?.(payload);
        } catch {
          parsed = undefined;
        }
        if (parsed === undefined) {
          recordPrompt({ ...base, payloadBytes: Buffer.byteLength(JSON.stringify(payload) ?? "") }, dir);
          return;
        }
        recordPrompt({ ...base, ...parsed }, dir);
      },
    })],
  });
}
