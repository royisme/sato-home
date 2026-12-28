// Purpose: proves `device tools`, `device call` and `device cert` handle door JSON payloads, gateway errors and IP/DNS SAN validation with injected fetch and temp homes (r-hacli-1).

import { X509Certificate } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, spyOn, test } from "bun:test";
import { SERVER_PORT } from "../channels/page/gateway";
import { certDeviceCommand, deviceCallCommand, deviceToolsCommand, type DoorFetch } from "./device";

const PAGE = `<html><script>const TOKEN = "t-1";</script></html>`;

type Route = { url: string; method: string; body?: string };

/** A `fetch` that answers the page and the door's two routes, recording every request. */
function fakeFetch(answers: { tools?: object; call?: object; pageStatus?: number } = {}) {
  const requests: Route[] = [];
  const impl: DoorFetch = async (input, init) => {
    const url = String(input);
    requests.push({ url, method: init?.method ?? "GET", ...(init?.body === undefined ? {} : { body: String(init.body) }) });
    if (url === `http://127.0.0.1:${SERVER_PORT}/`) {
      return new Response(PAGE, { status: answers.pageStatus ?? 200 });
    }
    if (url.startsWith(`http://127.0.0.1:${SERVER_PORT}/device/tools`)) {
      return Response.json(answers.tools ?? {
        card: { name: "Room audio board", state: "in its room", notes: ["n1"] },
        tools: [{ name: "device_y", description: "d", parameters: { type: "object" } }],
      });
    }
    if (url.startsWith(`http://127.0.0.1:${SERVER_PORT}/device/call`)) {
      return Response.json(answers.call ?? { ok: true, text: "ran" });
    }
    return new Response("not found", { status: 404 });
  };
  return { impl, requests };
}

/** Runs one device handler with the console recorded. */
async function capture(action: () => Promise<number> | number): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const log = spyOn(console, "log").mockImplementation((line) => void out.push(line === undefined ? "" : String(line)));
  const error = spyOn(console, "error").mockImplementation((line) => void err.push(String(line)));
  try {
    const code = await action();
    return { code, out, err };
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
}

test("`device tools` prints the card and each tool, and exits 0", async () => {
  const { impl, requests } = fakeFetch();
  const answer = await capture(() => deviceToolsCommand(impl));
  expect(answer.code).toBe(0);
  expect(answer.out).toEqual([
    "Room audio board: in its room",
    "n1",
    "",
    "device_y",
    "d",
    'input: {"type":"object"}',
  ]);
  expect(requests.map((request) => request.method)).toEqual(["GET", "GET"]);
  expect(requests[1]!.url).toBe(`http://127.0.0.1:${SERVER_PORT}/device/tools?token=t-1`);
});

test("`device call` exits 0 on ok and 1 on a refusal, printing the text", async () => {
  const ok = await capture(() => deviceCallCommand("device_stop_audio", undefined, fakeFetch({ call: { ok: true, text: "Nothing was playing." } }).impl));
  expect(ok.code).toBe(0);
  expect(ok.out).toEqual(["Nothing was playing."]);
  const refused = await capture(() => deviceCallCommand("device_y", '{"n":"1"}', fakeFetch({ call: { ok: false, text: "No device tool \"device_y\"." } }).impl));
  expect(refused.code).toBe(1);
  expect(refused.out).toEqual(['No device tool "device_y".']);
});

test("a json argument that is not a JSON object prints an error and sends nothing", async () => {
  const { impl, requests } = fakeFetch();
  const answer = await capture(() => deviceCallCommand("device_y", "[1]", impl));
  expect(answer.code).toBe(1);
  expect(answer.err[0]).toMatch(/^error:/);
  expect(requests).toEqual([]);
});

test("a gateway that does not answer, or a page with no token, is one line and exit 1", async () => {
  const dead: DoorFetch = async () => {
    throw new Error("connection refused");
  };
  const answer = await capture(() => deviceToolsCommand(dead));
  expect(answer.code).toBe(1);
  expect(answer.err).toEqual([`The gateway does not answer on 127.0.0.1:${SERVER_PORT}.`]);
  const noToken = await capture(() => deviceToolsCommand(fakeFetch({ pageStatus: 500 }).impl));
  expect(noToken.code).toBe(1);
  expect(noToken.err).toEqual([`The gateway does not answer on 127.0.0.1:${SERVER_PORT}.`]);
});

test("an answer that is not 200 is its status and body on one line, exit 1", async () => {
  const impl: DoorFetch = async (input) => {
    if (String(input).endsWith("/")) return new Response(PAGE);
    return new Response("boom", { status: 500 });
  };
  const answer = await capture(() => deviceToolsCommand(impl));
  expect(answer.code).toBe(1);
  expect(answer.err).toEqual(["500 boom"]);
});

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

/** The subject alternative names of the `device.crt` that `device cert <value>` made in a temp home. */
async function certSan(value: string): Promise<{ code: number; san: string | undefined; made: boolean; err: string[] }> {
  const home = mkdtempSync(join(tmpdir(), "devcert-"));
  homes.push(home);
  const answer = await capture(() => certDeviceCommand(value, home));
  const file = join(home, "tls", "device.crt");
  const made = existsSync(file);
  return { code: answer.code, san: made ? new X509Certificate(readFileSync(file)).subjectAltName : undefined, made, err: answer.err };
}

test("`device cert` puts a host name as DNS and an IP address as IP in the SAN", async () => {
  expect((await certSan("mac.local")).san).toBe("DNS:mac.local");
  expect((await certSan("192.0.2.10")).san).toBe("IP Address:192.0.2.10");
});

test("`device cert` with a value that is neither exits 1, runs no openssl and leaves no device.crt", async () => {
  const answer = await certSan("192.0.2.10,DNS:evil");
  expect(answer.code).toBe(1);
  expect(answer.made).toBe(false);
  expect(answer.err).toEqual(["192.0.2.10,DNS:evil is not an IP address or a host name"]);
});
