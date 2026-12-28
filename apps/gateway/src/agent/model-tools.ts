// The controller's model tools (docs/architecture.md 6.1, s-tg-12): `set_task_model` and
// `set_voice_provider`. The host validates every id against its allowlist; a model not on it is
// refused with the list, and the result states what was set. `start_task`'s own `model` field is
// checked in `agent/tools.ts` with the same `taskModelRefusal`.

import { defineTool } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { voicePairId, type ModelChoice } from "./model-choice";

const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });

/** The refusal for a task model off the list, or undefined when it is allowed. */
export function taskModelRefusal(models: ModelChoice | undefined, model: string): string | undefined {
  if (models === undefined) return "Task models are not available here.";
  const choices = models.taskChoices();
  if (models.taskKind() !== "pi") return `The ${models.taskKind()} executor takes no model.`;
  if (choices.length === 0) return "No task model is on the allowlist, so none can be chosen.";
  return choices.includes(model) ? undefined : `model_not_allowed: "${model}". Allowed task models: ${choices.join(", ")}.`;
}

/** `models` is read at call time, as `host.reminders` is: a test that builds the tools alone passes none. */
export function createModelTools(models: () => ModelChoice | undefined) {
  const setTaskModel = defineTool({
    name: "set_task_model",
    description:
      "Set the default model of later background tasks. Only a model on the task allowlist is accepted; a refusal lists the allowed ones.",
    parameters: obj({ model: str({ minLength: 1 }) }),
    execute: async (args) => {
      const held = models();
      const refusal = taskModelRefusal(held, args.model);
      if (refusal !== undefined || held === undefined) return text(refusal ?? "");
      const result = held.switchTask(args.model);
      return text(
        result === "same"
          ? `The default task model is already ${args.model}.`
          : `The default task model for later tasks is now ${args.model}.`,
      );
    },
  });

  const setVoiceProvider = defineTool({
    name: "set_voice_provider",
    description:
      "Set the speech-to-text and text-to-speech models of the audio channel. Only a listed pair is accepted.",
    parameters: obj({ stt: str({ minLength: 1 }), tts: str({ minLength: 1 }) }),
    execute: async (args) => {
      const held = models();
      if (held === undefined) return text("Voice providers are not available here.");
      const result = held.switchVoice(`${args.stt}+${args.tts}`);
      if (result === "unknown") {
        const pairs = held.voiceChoices().map((pair) => `stt ${pair.stt.model} with tts ${pair.tts.model}`);
        return text(`pair_not_allowed: stt "${args.stt}" with tts "${args.tts}". Allowed pairs: ${pairs.join("; ")}.`);
      }
      const now = voicePairId(held.voice());
      return text(
        result === "same"
          ? `The voice pair is already ${now}.`
          : `The voice pair is now ${now}; it applies from the next audio session.`,
      );
    },
  });

  return [setTaskModel, setVoiceProvider] as const;
}
