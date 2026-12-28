// Tests the gateway's update of the board's firmware (k-otapath-1): `imageId`, every refusal of `send`, the 200, 409 and 504 mappings, and that `image` serves the bytes only during the call, for that device and id.

import { expect, test } from "bun:test";
import { RpcError } from "@livekit/rtc-node";
import { APP_SLOT_BYTES, createBoardUpdate, imageId, UPDATE_METHOD, UPDATE_TIMEOUT_MS } from "./board-update";

/** A 0xd0-byte app image: 0xe9, the app description magic at 0x20, and `fill` in the id bytes 0xb0..0xd0. */
function fixture(fill = 0xab, length = 0xd0): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(length);
  bytes[0] = 0xe9;
  new DataView(bytes.buffer).setUint32(0x20, 0xabcd5432, true);
  bytes.fill(fill, 0xb0, 0xd0);
  return bytes;
}
const ID = "ab".repeat(32);

type Call = { device: string; method: string; payload: string; timeoutMs: number };
/** A hub whose `call` the test settles by hand. */
function fakeHub(linked: string[]) {
  const calls: Call[] = [];
  let settle!: { resolve: (payload: string) => void; reject: (error: Error) => void };
  const hub = {
    linked: () => linked,
    call: (device: string, method: string, payload: string, timeoutMs: number) => {
      calls.push({ device, method, payload, timeoutMs });
      return new Promise<string>((resolve, reject) => {
        settle = { resolve, reject };
      });
    },
  };
  return { hub, calls, settle: () => settle };
}
const make = (linked: string[]) => {
  const stages: { stage: string; fields?: Record<string, unknown> }[] = [];
  const fake = fakeHub(linked);
  const update = createBoardUpdate({ hub: fake.hub, onStage: (stage, fields) => void stages.push({ stage, fields }) });
  return { ...fake, update, stages };
};

test("imageId reads the 64 hex digits at 0xb0 and gives null for a wrong first byte or magic word", () => {
  expect(imageId(fixture())).toBe(ID);
  const firstByte = fixture();
  firstByte[0] = 0x00;
  expect(imageId(firstByte)).toBeNull();
  const magic = fixture();
  magic[0x20] = 0x00;
  expect(imageId(magic)).toBeNull();
  expect(imageId(fixture(0xab, 0xcf))).toBeNull();
});

test("send refuses: not an app image, larger than a slot, an update running, no board, two boards", async () => {
  const one = make(["sat-1"]);
  expect(await one.update.send(new Uint8Array(10))).toEqual({ status: 400, body: { error: "not an app image" } });
  expect(await one.update.send(fixture(0xab, APP_SLOT_BYTES + 1))).toEqual({ status: 400, body: { error: "larger than an app slot" } });
  expect(one.calls).toEqual([]);

  const first = one.update.send(fixture());
  expect(await one.update.send(fixture(0xcd))).toEqual({ status: 409, body: { error: "an update is running" } });
  one.settle().resolve("{}");
  await first;

  expect(await make([]).update.send(fixture())).toEqual({ status: 409, body: { error: "no board linked" } });
  expect(await make(["a", "b"]).update.send(fixture())).toEqual({ status: 409, body: { error: "2 boards linked" } });
});

test("send calls the board once and maps its answer: 200, 409 for the board's error, 504 for any other rejection", async () => {
  const ok = make(["sat-1"]);
  const running = ok.update.send(fixture());
  expect(ok.calls).toEqual([{ device: "sat-1", method: UPDATE_METHOD, payload: JSON.stringify({ image: ID }), timeoutMs: UPDATE_TIMEOUT_MS }]);
  ok.settle().resolve('{"installed":"x"}');
  expect(await running).toEqual({ status: 200, body: { device: "sat-1", image: ID, installed: true } });
  expect(ok.stages.map((s) => s.stage)).toEqual(["board_update_sent", "board_update_done"]);
  expect(ok.stages[1]!.fields).toEqual({ device: "sat-1", image: ID, ok: true });

  const refused = make(["sat-1"]);
  const refusedRun = refused.update.send(fixture());
  refused.settle().reject(new RpcError(RpcError.ErrorCode.APPLICATION_ERROR, "recording"));
  expect(await refusedRun).toEqual({ status: 409, body: { device: "sat-1", image: ID, error: "recording" } });
  expect(refused.stages[1]!.fields).toEqual({ device: "sat-1", image: ID, ok: false, error: "recording" });

  const silent = make(["sat-1"]);
  const silentRun = silent.update.send(fixture());
  silent.settle().reject(new RpcError(RpcError.ErrorCode.RESPONSE_TIMEOUT, "rpc timeout"));
  expect(await silentRun).toEqual({ status: 504, body: { device: "sat-1", image: ID, error: "no answer from the board: rpc timeout" } });
});

test("image returns the bytes only during the call and only for that device and id", async () => {
  const t = make(["sat-1"]);
  const bytes = fixture();
  expect(t.update.image("sat-1", ID)).toBeUndefined();
  const running = t.update.send(bytes);
  expect(t.update.image("sat-1", ID)).toBe(bytes);
  expect(t.update.image("sat-2", ID)).toBeUndefined();
  expect(t.update.image("sat-1", "cd".repeat(32))).toBeUndefined();
  expect(t.stages.filter((s) => s.stage === "board_image_served")).toHaveLength(1);
  expect(t.stages.find((s) => s.stage === "board_image_served")!.fields).toEqual({ device: "sat-1", image: ID, bytes: 0xd0 });
  t.settle().resolve("{}");
  await running;
  expect(t.update.image("sat-1", ID)).toBeUndefined();
});
