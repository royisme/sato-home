// Direct Google Gemini Decisions API judge (k-geminidecision-1): calls Google's v1beta/decisions
// endpoint with the conversation text and, on voice turns, the owner's 16 kHz mono PCM encoded as
// WAV to get both the addressed answer and the vocal tone in one request. A failure never throws: it
// returns an `error` answer with the API key scrubbed. The question and the conversation's form are
// both judges' (k-gate-1).
//
// Callers: `controller/judge.ts` and `config/distribution.private.ts`. Tests pass a fake `fetch` and test key.

import type { VoiceTone } from "../types";
import { wav } from "../voice/wav";

export type JudgeLine = { who: "owner" | "agent"; text: string };
/** `name` is the agent's, for the question; absent: the question names nobody. */
export type JudgeInput = { text: string; lines: JudgeLine[]; signal: AbortSignal; audio?: Int16Array; name?: string };
export type JudgeAnswer = { choice: string; confidence: number; ms: number; tone?: VoiceTone } | { error: string; ms: number };

export type GeminiDecisionDeps = {
  model: string;
  apiKey?: string;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
};

/** Google's REST endpoint for Gemini decision models; the API key goes in a header, never the URL. */
export const GEMINI_DECISIONS_URL = "https://generativelanguage.googleapis.com/v1beta/decisions";
/** The error texts the judge's log line tells apart from any other failure. */
export const JUDGE_TIMEOUT = "timeout";
export const JUDGE_NO_ENDPOINT = "no_endpoint";

/** The judge's whole wait (section 2a): the mouth's first word is held this long at most. */
export const JUDGE_TIMEOUT_MS = 1000;
/** Trailing audio window cap: 30 seconds at 16 kHz mono PCM16. */
const MAX_AUDIO_SAMPLES = 16_000 * 30;
/** Provider prefix stripped before sending the bare Gemini model id to Google's API. */
const GOOGLE_PREFIX = "google/";

/** The one question for both judges (k-gate-1): was the last line said to the agent? The texts are the measured ones (`docs/items/k-gate-1.evidence.md`). */
export const addressedQuestion = (name?: string) => ({
  type: "choice",
  instructions: `A voice assistant${name === undefined ? "" : ` named ${name}`} stands on a desk in a home. Its microphone hears everything in the room: talk between people, phone calls, a TV, a language lesson. Decide if the last line was said to the assistant.`,
  criteria: {
    to_assistant: `said to the assistant: ${name === undefined ? "" : "its name, "}a request, a question for it, a greeting, or a reply to what it just said`,
    not_to_assistant: "not said to the assistant: people talking to each other, a call, a lesson, a TV, or a scrap of talk",
  },
});

/** Acoustic vocal tone choices evaluated alongside the addressed question when voice audio is present. */
export const TONE_CRITERIA = {
  neutral: "calm, matter-of-fact, ordinary conversational tone",
  happy: "warm, cheerful, amused, or excited tone",
  frustrated: "annoyed, impatient, irritated, or angry tone",
  tired: "low-energy, sleepy, weary, or sighed tone",
  anxious: "hurried, tense, worried, or stressed tone",
  sad: "down, discouraged, or upset tone",
  whispered: "very quiet, hushed, or whispered voice",
} as const;

/** Formats recent conversation lines followed by the latest message for a judge call; a microphone proves no speaker, so an owner line is the room's voice (k-gate-1). */
export function formatJudgeConversation(input: Pick<JudgeInput, "text" | "lines">): string {
  return [...input.lines, { who: "owner", text: input.text }].map((line) => `${line.who === "owner" ? "voice in the room" : "assistant"}: ${line.text}`).join("\n");
}

export async function judgeWithGemini(input: JudgeInput, deps: GeminiDecisionDeps): Promise<JudgeAnswer> {
  const apiKey = deps.apiKey;
  if (!apiKey) return { error: JUDGE_NO_ENDPOINT, ms: 0 };
  // Start the wait timer and 1 s abort budget before WAV/base64/JSON encoding so `ms` reflects the mouth's real wait.
  const start = Date.now();
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(JUDGE_TIMEOUT_MS)]);
  const hasAudio = input.audio !== undefined && input.audio.length > 0;
  try {
    const conversationText = formatJudgeConversation(input);
    const model = deps.model.startsWith(GOOGLE_PREFIX) ? deps.model.slice(GOOGLE_PREFIX.length) : deps.model;
    const question = addressedQuestion(input.name);
    const payloadBody = hasAudio
      ? {
          model,
          input: [
            { type: "text", text: conversationText },
            {
              type: "audio",
              mime_type: "audio/wav",
              data: Buffer.from(
                wav(input.audio!.length > MAX_AUDIO_SAMPLES ? input.audio!.subarray(input.audio!.length - MAX_AUDIO_SAMPLES) : input.audio!),
              ).toString("base64"),
            },
          ],
          questions: {
            addressed: question,
            tone: {
              type: "choice",
              instructions: "Classify the speaker's acoustic vocal tone and emotion from the audio alone. Report only vocal tone, not intent or addressee.",
              criteria: TONE_CRITERIA,
            },
          },
        }
      : {
          model,
          input: conversationText,
          questions: { addressed: question },
        };
    const response = await (deps.fetch ?? fetch)(GEMINI_DECISIONS_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify(payloadBody),
      signal,
    });
    if (!response.ok) return { error: `status ${response.status}`, ms: Date.now() - start };
    // Boundary: validate the wire payload once here (D11, D12).
    const raw: unknown = await response.json();
    const answers = typeof raw === "object" && raw !== null && "answers" in raw
      ? (raw as { answers?: unknown }).answers
      : undefined;
    const addressed = typeof answers === "object" && answers !== null && "addressed" in answers
      ? (answers as { addressed?: { choice?: unknown; confidence?: unknown } }).addressed
      : undefined;
    if (typeof addressed?.choice !== "string" || typeof addressed.confidence !== "number") {
      return { error: "no addressed answer", ms: Date.now() - start };
    }
    const rawTone = hasAudio && typeof answers === "object" && answers !== null && "tone" in answers
      ? (answers as { tone?: { choice?: unknown; confidence?: unknown } }).tone
      : undefined;
    const tone: VoiceTone | undefined =
      typeof rawTone?.choice === "string"
      && typeof rawTone.confidence === "number"
      && Object.hasOwn(TONE_CRITERIA, rawTone.choice)
        ? { label: rawTone.choice, confidence: rawTone.confidence }
        : undefined;
    return {
      choice: addressed.choice,
      confidence: addressed.confidence,
      ms: Date.now() - start,
      ...(tone === undefined ? {} : { tone }),
    };
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    return {
      error: error instanceof Error && error.name === "TimeoutError" ? JUDGE_TIMEOUT : text.replaceAll(apiKey, "").slice(0, 200),
      ms: Date.now() - start,
    };
  }
}
