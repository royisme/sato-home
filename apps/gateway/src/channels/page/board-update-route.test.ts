// Tests `POST /board/update` (k-otapath-1): the handler's method and no-listener answers, that it passes the body to `send` and returns its status and body, and that it lifts Bun's idle limit to 120 s.

import { expect, test } from "bun:test";
import type { BoardUpdate, UpdateAnswer } from "../device/board-update";
import { handleBoardUpdate } from "./board-update-route";

const post = (body: Uint8Array<ArrayBuffer> = new Uint8Array([1, 2, 3])) =>
  new Request("http://127.0.0.1/board/update", { method: "POST", body });

/** A fake Bun server that records `timeout` calls. */
const fakeServer = () => {
  const timeouts: number[] = [];
  return { server: { timeout: (_request: Request, seconds: number) => void timeouts.push(seconds) }, timeouts };
};

test("GET is 404 and no update is 503", async () => {
  const { server } = fakeServer();
  const get = await handleBoardUpdate(new Request("http://127.0.0.1/board/update"), server, undefined);
  expect(get.status).toBe(404);
  const none = await handleBoardUpdate(post(), server, undefined);
  expect(none.status).toBe(503);
  expect(await none.text()).toBe("no device listener");
});

test("a POST passes its bytes to send, returns its status and body, and sets the 120 s idle limit", async () => {
  const { server, timeouts } = fakeServer();
  const received: Uint8Array<ArrayBuffer>[] = [];
  const answer: UpdateAnswer = { status: 409, body: { device: "sat-1", image: "ab", error: "recording" } };
  const update: BoardUpdate = {
    send: async (bytes) => {
      received.push(bytes);
      return answer;
    },
    image: () => undefined,
  };
  const response = await handleBoardUpdate(post(new Uint8Array([9, 8, 7])), server, update);
  expect(response.status).toBe(409);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual(answer.body);
  expect(received).toEqual([new Uint8Array([9, 8, 7])]);
  expect(timeouts).toEqual([120]);
});
