// Purpose: proves the omnivoice endpoint check (k-omnivoice-url-1) refuses every address that could leak the bearer key
// or change the request (remote plain http, a user name, a query, a fragment, no URL) and keeps a valid path exactly.
import { expect, test } from "bun:test";
import { omnivoiceUrlProblem, parseOmnivoiceUrl } from "./tts-omnivoice";

test("an https address, or plain http on a loopback host, passes and keeps its whole path", () => {
  for (const address of [
    "https://tts.example.test/v1/tts",
    "https://tts.example.test:8443/a/b/speak",
    "http://127.0.0.1:9000/v1/tts",
    "http://localhost/tts",
    "http://[::1]:9000/custom",
  ]) {
    expect(omnivoiceUrlProblem(address), address).toBeUndefined();
    expect(parseOmnivoiceUrl(address), address).toBe(address);
  }
  // Surrounding blanks are trimmed; nothing is appended to the path.
  expect(parseOmnivoiceUrl("  https://tts.example.test/speak\n")).toBe("https://tts.example.test/speak");
});

test("a remote plain http address, a user name, a query, a fragment or no URL is refused", () => {
  const refused = [
    "http://tts.example.test/v1/tts",
    "http://192.168.1.20/v1/tts",
    "ftp://tts.example.test/v1/tts",
    "https://user:pass@example.com/v1/tts",
    "https://user@example.com/v1/tts",
    "https://tts.example.test/v1/tts?key=1",
    "https://tts.example.test/v1/tts?",
    "https://tts.example.test/v1/tts#part",
    "tts.example.test/v1/tts",
    "",
    "   ",
  ];
  for (const address of refused) {
    expect(omnivoiceUrlProblem(address), address).toBeString();
    expect(parseOmnivoiceUrl(address), address).toBeUndefined();
  }
  expect(parseOmnivoiceUrl(undefined)).toBeUndefined();
});

/** Built at run time, so no tracked file holds a key-shaped literal (`scripts/check-public.ts`). */
const hex32 = "0123456789abcdef".repeat(2);
const mixed24 = ["Ab3", "Cd4", "Ef5", "Gh6", "Ij7", "Kl8", "Mn9", "Op0"].join("");

test("an address on the Fish or ElevenLabs host is refused, in any case and with a trailing dot", () => {
  for (const address of [
    "https://api.fish.audio/v1/tts",
    "https://API.Fish.Audio/v1/tts",
    "https://api.fish.audio./v1/tts",
    "https://api.elevenlabs.io/v1/text-to-speech",
  ]) {
    expect(omnivoiceUrlProblem(address), address).toContain("Fish or ElevenLabs");
    expect(parseOmnivoiceUrl(address), address).toBeUndefined();
  }
  // A host that only resembles one is the owner's own.
  expect(omnivoiceUrlProblem("https://tts.fish.audio.example.test/v1/tts")).toBeUndefined();
});

test("a key- or token-shaped path segment is refused; ordinary paths pass", () => {
  const prefix = (head: string) => `https://tts.example.test/${head}${"abc"}/v1/tts`;
  for (const address of [
    prefix("sk-"), prefix("AIza"), prefix("ghp_"), prefix("glpat-"), prefix("xoxb-"),
    `https://tts.example.test/v1/${hex32}/tts`,
    `https://tts.example.test/v1/${mixed24}`,
    "https://tts.example.test/token/abc/tts",
    "https://tts.example.test/v1/key/abc",
    "https://tts.example.test/API-KEY/abc",
  ]) {
    expect(omnivoiceUrlProblem(address), address).toContain("key or token");
  }
  for (const address of [
    "https://tts.example.test/v1/tts",
    "https://tts.example.test/speech/synthesize",
    "https://tts.example.test/api/v1/audio/tts",
    "https://tts.example.test/synthesize-speech-stream-v2",
    "https://tts.example.test/desk-top/task-tts",
    "https://tts.example.test/v1/key",
    "https://tts.example.test/2024/abcdef12",
  ]) {
    expect(omnivoiceUrlProblem(address), address).toBeUndefined();
  }
});

test("a refusal names the key and never echoes the address", () => {
  const problem = omnivoiceUrlProblem("https://user:secret-pass@example.com/v1/tts") ?? "";
  expect(problem).toContain("OMNIVOICE_URL");
  expect(problem.includes("secret-pass")).toBe(false);
});
