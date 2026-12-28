// A failed chat turn's line names its cause (rate limit, timeout, refused key, unreachable provider) without echoing the error, and any other error keeps the general turnFailed line (k-webtools-1).
import { expect, test } from "bun:test";
import { classifyTurnError } from "./telegram-error";
import { TURN_ERROR_LINES } from "./telegram-card-lines";
import { CHAT_LINES } from "./telegram-lines";

test("each cause maps to its line in both languages", () => {
  const cases: [unknown, keyof (typeof TURN_ERROR_LINES)["en"]][] = [
    [new Error("429 Too Many Requests"), "rateLimited"],
    [new Error("RESOURCE_EXHAUSTED: quota"), "rateLimited"],
    [new Error("Rate limit reached for model"), "rateLimited"],
    [Object.assign(new Error("The operation timed out."), { name: "TimeoutError" }), "timedOut"],
    [new Error("request aborted"), "timedOut"],
    [new Error("401 Unauthorized: invalid api key sk-abcdefgh12345678"), "unauthorized"],
    [new Error("HTTP 403"), "unauthorized"],
    [new TypeError("fetch failed", { cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }) }), "unavailable"],
    [new Error("503 Service Unavailable: overloaded"), "unavailable"],
    ["getaddrinfo ENOTFOUND api.example", "unavailable"],
  ];
  for (const [error, cause] of cases)
    for (const lang of ["zh", "en"] as const) expect(classifyTurnError(error, lang)).toBe(TURN_ERROR_LINES[lang][cause]);
});

test("any other error keeps turnFailed, a code inside a longer number is no status, and no line echoes the error", () => {
  for (const error of [new Error("the conversation closed"), new Error("model call failed"), new Error("message_id 14290 not found"), undefined])
    for (const lang of ["zh", "en"] as const) expect(classifyTurnError(error, lang)).toBe(CHAT_LINES[lang].turnFailed);
  expect(classifyTurnError(new Error("401 invalid api key sk-abcdefgh12345678"), "en")).not.toContain("sk-");
});
