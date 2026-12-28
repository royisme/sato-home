// Direct Google Gemini Decisions API judge (k-geminidecision-1): calls Google's v1beta/decisions
// endpoint with the conversation text and, on voice turns, the owner's 16 kHz mono PCM encoded as
// WAV to get both routing and vocal tone in one request. A failure never throws: it returns an
// `error` answer with the API key scrubbed.
//
// Caller: `controller/judge.ts`. Tests pass a fake `fetch` and test key.

import type { VoiceTone } from "../types";
import { wav } from "../voice/stt-batch";

export type JudgeLine = { who: "owner" | "agent"; text: string };
export type JudgeInput = { text: string; lines: JudgeLine[]; signal: AbortSignal; audio?: Int16Array };
export type JudgeAnswer = { choice: string; confidence: number; ms: number; tone?: VoiceTone } | { error: string; ms: number };

export type GeminiDecisionDeps = {
  model: string;
  apiKey?: string;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
};

/** Google's REST endpoint for Gemini decision models; the API key goes in a header, never the URL. */
export const GEMINI_DECISIONS_URL = "https://generativelanguage.googleapis.com/v1beta/decisions";
/** The error texts the wake rule tells apart from any other failure. */
export const JUDGE_TIMEOUT = "timeout";
export const JUDGE_NO_ENDPOINT = "no_endpoint";

/** The judge's whole wait (section 2a); it adds this much at most before the mouth's first word. */
export const JUDGE_TIMEOUT_MS = 1000;
/** Trailing audio window cap: 30 seconds at 16 kHz mono PCM16. */
const MAX_AUDIO_SAMPLES = 16_000 * 30;
/** Provider prefix stripped before sending the bare Gemini model id to Google's API. */
const GOOGLE_PREFIX = "google/";

/** What each routing choice means to the judge: host text that picks which mind gets the message, never what is said. */
export const ROUTING_CRITERIA = {
  fast: "a short chat answer, no research or tools",
  big: "needs research, tools, code, or careful reasoning",
  clarify: "the message is unclear",
};

/** Acoustic vocal tone choices evaluated alongside routing when voice audio is present. */
export const TONE_CRITERIA = {
  neutral: "calm, matter-of-fact, ordinary conversational tone",
  happy: "warm, cheerful, amused, or excited tone",
  frustrated: "annoyed, impatient, irritated, or angry tone",
  tired: "low-energy, sleepy, weary, or sighed tone",
  anxious: "hurried, tense, worried, or stressed tone",
  sad: "down, discouraged, or upset tone",
  whispered: "very quiet, hushed, or whispered voice",
} as const;

/** Formats recent conversation lines followed by the owner's latest message for a judge call. */
export function formatJudgeConversation(input: Pick<JudgeInput, "text" | "lines">): string {
  return [...input.lines.map((line) => `${line.who}: ${line.text}`), `owner: ${input.text}`].join("\n");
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
    const routingQuestion = { type: "choice", instructions: "Route the owner's latest message.", criteria: ROUTING_CRITERIA };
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
            routing: routingQuestion,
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
          questions: { routing: routingQuestion },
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
    const routing = typeof answers === "object" && answers !== null && "routing" in answers
      ? (answers as { routing?: { choice?: unknown; confidence?: unknown } }).routing
      : undefined;
    if (typeof routing?.choice !== "string" || typeof routing.confidence !== "number") {
      return { error: "no routing answer", ms: Date.now() - start };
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
      choice: routing.choice,
      confidence: routing.confidence,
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
