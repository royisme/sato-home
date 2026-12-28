// Tests GET /device/link and GET /device/image/<id> on the device listener (bearer auth, 503 unconfigured, 400 non-upgrade, POST 404, the image only during its update) and the relay's board room JWT claims.
import { afterEach, expect, test } from "bun:test";
import { mintBoardToken, type BoardLinkRoom } from "../device/board-link";
import { imageId } from "../device/board-update";
import { startDeviceServer, type DeviceOptions } from "./device-server";

let stopServer: (() => Promise<void>) | undefined;

afterEach(async () => {
  await stopServer?.();
  stopServer = undefined;
});

function startTestServer(overrides: Partial<DeviceOptions> = {}): number {
  const started = startDeviceServer({
    host: "127.0.0.1",
    port: 0,
    authenticate: (token) => (token === "good-token" ? "sat-1" : null),
    ...overrides,
  });
  stopServer = () => started.stop(true);
  return started.port;
}

function decodeJwtPayload(jwt: string): Record<string, unknown> {
  const parts = jwt.split(".");
  expect(parts).toHaveLength(3);
  const raw = Buffer.from(parts[1]!, "base64url").toString("utf8");
  return JSON.parse(raw) as Record<string, unknown>;
}

test("mintBoardToken produces a JWT for board-<device> in room device with join, publish, and subscribe", async () => {
  // Purpose: verify the relay's minted LiveKit token carries board-<device> identity, room device grants, and 24 h TTL.
  const minted = await mintBoardToken(
    {
      url: "ws://127.0.0.1:7880",
      apiKey: "devkey",
      apiSecret: "secret-that-is-long-enough-for-hs256",
    },
    "sat-1",
  );
  expect(minted.url).toBe("ws://127.0.0.1:7880");
  const payload = decodeJwtPayload(minted.token);
  expect(payload.sub).toBe("board-sat-1");
  expect(payload.video).toEqual({
    room: "device",
    roomJoin: true,
    canPublish: true,
    canSubscribe: true,
  });
  expect(Number(payload.exp) - Number(payload.nbf ?? payload.iat)).toBe(24 * 60 * 60);
});

test("GET /device/link returns 401 without a valid bearer token, 503 unconfigured, and 400 without upgrade", async () => {
  // Purpose: verify GET /device/link auth order (401 -> 503 -> 400) and method guard (POST -> 404).
  const unconfiguredPort = startTestServer();
  const missing = await fetch(`http://127.0.0.1:${unconfiguredPort}/device/link`);
  expect(missing.status).toBe(401);
  const wrong = await fetch(`http://127.0.0.1:${unconfiguredPort}/device/link`, {
    headers: { authorization: "Bearer wrong-token" },
  });
  expect(wrong.status).toBe(401);
  const noConfig = await fetch(`http://127.0.0.1:${unconfiguredPort}/device/link`, {
    headers: { authorization: "Bearer good-token" },
  });
  expect(noConfig.status).toBe(503);
  expect(await noConfig.text()).toBe("voice room not configured");

  await stopServer?.();
  stopServer = undefined;

  const port = startTestServer({
    livekitUrl: "ws://127.0.0.1:7880",
    livekitApiKey: "devkey",
    livekitApiSecret: "secret-that-is-long-enough-for-hs256",
  });
  const plainGet = await fetch(`http://127.0.0.1:${port}/device/link`, {
    headers: { authorization: "Bearer good-token" },
  });
  expect(plainGet.status).toBe(400);

  const postLink = await fetch(`http://127.0.0.1:${port}/device/link`, {
    method: "POST",
    headers: { authorization: "Bearer good-token" },
  });
  expect(postLink.status).toBe(404);
});

/** A 0xd0-byte app image whose id bytes (0xb0..0xd0) all hold `fill`. */
function fixtureImage(fill: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(0xd0);
  bytes[0] = 0xe9;
  new DataView(bytes.buffer).setUint32(0x20, 0xabcd5432, true);
  bytes.fill(fill, 0xb0);
  return bytes;
}

test("GET /device/image/<id>: 401 counts toward 429, 404 without an update, the bytes only during the update of that device", async () => {
  // Purpose: verify the image path's limiter and token check, and that it serves only the running update's image to its own device.
  let now = 0;
  const calls: string[] = [];
  const room: BoardLinkRoom = {
    async connect() {},
    async disconnect() {},
    async publishMicrophone() {
      return { async captureFrame() {} };
    },
    async publishData() {},
    registerRpcMethod() {},
    onTrackSubscribed() {},
    onTrackUnsubscribed() {},
    onDataReceived() {},
    onParticipantDisconnected() {},
    onDisconnected() {},
  };
  const started = startDeviceServer({
    host: "127.0.0.1",
    port: 0,
    authenticate: (token) => (token === "good-token" ? "sat-1" : token === "other-token" ? "sat-2" : null),
    livekitUrl: "ws://127.0.0.1:7880",
    livekitApiKey: "devkey",
    livekitApiSecret: "secret-that-is-long-enough-for-hs256",
    createBoardRoom: () => room,
    now: () => now,
    onStage: (stage) => void calls.push(stage),
  });
  stopServer = () => started.stop(true);
  const bytes = fixtureImage(0x11);
  const id = imageId(bytes)!;
  const url = `http://127.0.0.1:${started.port}/device/image/${id}`;
  const as = (token: string) => ({ headers: { authorization: `Bearer ${token}` } });

  expect((await fetch(url, as("good-token"))).status).toBe(404);

  // One linked board ("sat-1") so that send reaches the call; the relay never answers, so the update runs.
  const ws = Reflect.construct(WebSocket, [`ws://127.0.0.1:${started.port}/device/link`, { headers: { authorization: "Bearer good-token" } }]) as WebSocket;
  const ready = new Promise<void>((resolve) => ws.addEventListener("message", () => resolve()));
  await ready;
  const running = started.update.send(bytes);
  while (!calls.includes("board_update_sent")) await Bun.sleep(5);

  const served = await fetch(url, as("good-token"));
  expect(served.status).toBe(200);
  expect(served.headers.get("content-type")).toBe("application/octet-stream");
  expect(new Uint8Array(await served.arrayBuffer())).toEqual(bytes);
  expect((await fetch(url, as("other-token"))).status).toBe(404);

  for (let i = 0; i < 5; i++) expect((await fetch(url, as("bad-token"))).status).toBe(401);
  expect((await fetch(url, as("bad-token"))).status).toBe(429);
  expect((await fetch(url, as("good-token"))).status).toBe(429);
  now += 61_000;
  expect((await fetch(url, as("good-token"))).status).toBe(200);

  ws.close();
  expect((await running).status).toBe(504);
  expect((await fetch(url, as("good-token"))).status).toBe(404);
});
