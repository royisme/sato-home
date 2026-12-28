// Purpose: proves `input <from> <text>` posts `{ from, text }` to the gateway's `/input` with the page's token, prints the answer's text, and exits 1 on a refusal, a bad status or a silent gateway (k-input-1).
import { expect, spyOn, test } from "bun:test";
import { SERVER_PORT } from "../channels/page/gateway";
import type { DoorFetch } from "./device";
import { inputCommand } from "./input";

const PAGE = `<html><script>const TOKEN = "t-1";</script></html>`;

type Route = { url: string; method: string; body?: string };

/** A `fetch` that answers the page and `/input`, recording every request. */
function fakeFetch(answer: { status?: number; body?: object | string; pageStatus?: number } = {}) {
  const requests: Route[] = [];
  const impl: DoorFetch = async (input, init) => {
    const url = String(input);
    requests.push({ url, method: init?.method ?? "GET", ...(init?.body === undefined ? {} : { body: String(init.body) }) });
    if (url === `http://127.0.0.1:${SERVER_PORT}/`) return new Response(PAGE, { status: answer.pageStatus ?? 200 });
    if (url.startsWith(`http://127.0.0.1:${SERVER_PORT}/input`)) {
      const body = answer.body ?? { ok: true, text: "applied: the input is queued for self." };
      return typeof body === "string" ? new Response(body, { status: answer.status ?? 200 }) : Response.json(body, { status: answer.status ?? 200 });
    }
    return new Response("not found", { status: 404 });
  };
  return { impl, requests };
}

async function capture(action: () => Promise<number>) {
  const out: string[] = [];
  const err: string[] = [];
  const log = spyOn(console, "log").mockImplementation((line) => void out.push(String(line)));
  const error = spyOn(console, "error").mockImplementation((line) => void err.push(String(line)));
  try {
    return { code: await action(), out, err };
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
}

test("an applied input prints the text and exits 0; the body sent is { from, text } with the token", async () => {
  const fake = fakeFetch();
  const run = await capture(() => inputCommand("bedroom-sensor", "button 1", fake.impl));
  expect(run).toEqual({ code: 0, out: ["applied: the input is queued for self."], err: [] });
  expect(fake.requests.at(-1)).toEqual({
    url: `http://127.0.0.1:${SERVER_PORT}/input?token=t-1`, method: "POST", body: JSON.stringify({ from: "bedroom-sensor", text: "button 1" }),
  });
});

test("a refusal prints its text and exits 1", async () => {
  const fake = fakeFetch({ body: { ok: false, text: "refused: text is empty." } });
  const run = await capture(() => inputCommand("a", " ", fake.impl));
  expect(run).toEqual({ code: 1, out: ["refused: text is empty."], err: [] });
});

test("a status other than 200 prints it on stderr and exits 1", async () => {
  const fake = fakeFetch({ status: 404, body: "no input door" });
  const run = await capture(() => inputCommand("a", "x", fake.impl));
  expect(run).toEqual({ code: 1, out: [], err: ["404 no input door"] });
});

test("a gateway that does not answer gives one line, exit 1, and nothing posted", async () => {
  const fake = fakeFetch({ pageStatus: 500 });
  const run = await capture(() => inputCommand("a", "x", fake.impl));
  expect(run).toEqual({ code: 1, out: [], err: [`The gateway does not answer on 127.0.0.1:${SERVER_PORT}.`] });
  expect(fake.requests.filter((request) => request.method === "POST")).toEqual([]);
});
