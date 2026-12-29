// End-to-end WebSocket seam tests for GET /device/link and the board relay (k-boardlink-1): auth/ready, bidirectional 640-byte PCM16, data topics, RPC replies/errors/timeouts/close, disconnect/replacement ordering, and gateway stop 1001 + 1s bound.

import { afterEach, describe, expect, test } from "bun:test";
import { AudioFrame, RpcError, type RpcInvocationData } from "@livekit/rtc-node";
import { startDeviceServer, type DeviceOptions, type DeviceServer } from "../page/device-server";
import { AGENT_IDENTITY } from "../voice/session";
import { WAKE_RPC_METHOD } from "../voice/room-reports";
import { WAKE_VERIFY_HEADER_BYTES, WAKE_VERIFY_MAGIC } from "./wake-verify";
import {
  createBoardLinkHub,
  createRtcBoardLinkRoom,
  mintBoardToken,
  readBoardLivekitCredentials,
  type BoardLinkAudioSource,
  type BoardLinkAudioTrack,
  type BoardLinkRoom,
} from "./board-link";
import { CALL_RPC, TOOLS_RPC } from "./device-board";

const TEST_CREDS = {
  livekitUrl: "ws://127.0.0.1:7880",
  livekitApiKey: "devkey",
  livekitApiSecret: "secret-that-is-long-enough-for-hs256",
};

type FakeRoomControl = {
  room: BoardLinkRoom;
  connectCalls: Array<{ url: string; token: string; autoSubscribe: boolean }>;
  publishedMicCount: number;
  capturedFrames: AudioFrame[];
  publishedData: Array<{ topic: string; payload: string; reliable: boolean }>;
  rpcHandlers: Map<string, (data: RpcInvocationData) => Promise<string>>;
  isConnected: boolean;
  disconnectedCount: number;
  emitTrackSubscribed(track: BoardLinkAudioTrack, identity: string): void;
  emitTrackUnsubscribed(track: BoardLinkAudioTrack, identity: string): void;
  emitData(payload: string, identity: string | undefined, topic: string): void;
  emitParticipantDisconnected(identity: string): void;
  emitDisconnected(): void;
};

type FakeRoomHooks = {
  onConnect?: () => Promise<void> | void;
  onPublish?: () => Promise<void> | void;
  onDisconnect?: () => Promise<void> | void;
};

// T12: Fake mirrors `@livekit/rtc-node` Room/LocalParticipant/RpcInvocationData/AudioStream contracts
// verified in `node_modules/@livekit/rtc-node/dist/{room,participant,rpc,audio_stream}.d.ts`.
function createFakeRoom(hooks: FakeRoomHooks = {}): FakeRoomControl {
  const trackSubListeners: Array<(track: BoardLinkAudioTrack, p: { identity: string }) => void> = [];
  const trackUnsubListeners: Array<(track: BoardLinkAudioTrack, p: { identity: string }) => void> = [];
  const dataListeners: Array<(payload: Uint8Array, p?: { identity: string }, topic?: string) => void> = [];
  const partDiscListeners: Array<(p: { identity: string }) => void> = [];
  const discListeners: Array<() => void> = [];
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  const control: FakeRoomControl = {
    connectCalls: [],
    publishedMicCount: 0,
    capturedFrames: [],
    publishedData: [],
    rpcHandlers: new Map(),
    isConnected: false,
    disconnectedCount: 0,
    room: {
      async connect(url, token, options) {
        control.connectCalls.push({ url, token, autoSubscribe: options.autoSubscribe });
        await hooks.onConnect?.();
        control.isConnected = true;
      },
      async disconnect() {
        // Mirrors rtc-node Room.disconnect() (`node_modules/@livekit/rtc-node/src/room.ts:403-406`):
        // a no-op until connect() has completed.
        if (!control.isConnected) return;
        control.isConnected = false;
        control.disconnectedCount += 1;
        await hooks.onDisconnect?.();
      },
      async publishMicrophone(): Promise<BoardLinkAudioSource> {
        control.publishedMicCount += 1;
        await hooks.onPublish?.();
        return {
          async captureFrame(frame: AudioFrame) {
            control.capturedFrames.push(frame);
          },
        };
      },
      async publishData(data, options) {
        control.publishedData.push({
          topic: options.topic,
          payload: decoder.decode(data),
          reliable: options.reliable,
        });
      },
      registerRpcMethod(method, handler) {
        control.rpcHandlers.set(method, handler);
      },
      onTrackSubscribed(listener) {
        trackSubListeners.push(listener);
      },
      onTrackUnsubscribed(listener) {
        trackUnsubListeners.push(listener);
      },
      onDataReceived(listener) {
        dataListeners.push(listener);
      },
      onParticipantDisconnected(listener) {
        partDiscListeners.push(listener);
      },
      onDisconnected(listener) {
        discListeners.push(listener);
      },
    },
    emitTrackSubscribed(track, identity) {
      for (const listener of trackSubListeners) listener(track, { identity });
    },
    emitTrackUnsubscribed(track, identity) {
      for (const listener of trackUnsubListeners) listener(track, { identity });
    },
    emitData(payload, identity, topic) {
      const encoded = encoder.encode(payload);
      const participant = identity === undefined ? undefined : { identity };
      for (const listener of dataListeners) listener(encoded, participant, topic);
    },
    emitParticipantDisconnected(identity) {
      for (const listener of partDiscListeners) listener({ identity });
    },
    emitDisconnected() {
      for (const listener of discListeners) listener();
    },
  };
  return control;
}

type ClientHandle = {
  ws: WebSocket;
  nextMessage(): Promise<string | Uint8Array>;
  closed: Promise<{ code: number; reason: string }>;
};

function openClient(port: number, token = "good-token"): ClientHandle {
  const ws = Reflect.construct(WebSocket, [
    `ws://127.0.0.1:${port}/device/link`,
    { headers: { authorization: `Bearer ${token}` } },
  ]) as WebSocket;
  ws.binaryType = "arraybuffer";
  const queue: Array<string | Uint8Array> = [];
  const waiters: Array<(msg: string | Uint8Array) => void> = [];
  ws.addEventListener("message", (ev) => {
    const item = typeof ev.data === "string" ? ev.data : new Uint8Array(ev.data as ArrayBuffer);
    const waiter = waiters.shift();
    if (waiter !== undefined) waiter(item);
    else queue.push(item);
  });
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.addEventListener("close", (ev) => resolve({ code: ev.code, reason: ev.reason }));
  });
  return {
    ws,
    closed,
    nextMessage() {
      const existing = queue.shift();
      if (existing !== undefined) return Promise.resolve(existing);
      return new Promise((resolve) => waiters.push(resolve));
    },
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await Bun.sleep(5);
  }
}

function makePcmFrame(seed: number): Uint8Array<ArrayBuffer> {
  const buf = new ArrayBuffer(640);
  const bytes = new Uint8Array(buf);
  const view = new Int16Array(buf);
  for (let i = 0; i < 320; i++) view[i] = seed + i;
  return bytes;
}

let activeServer: DeviceServer | undefined;

afterEach(async () => {
  await activeServer?.stop(true);
  activeServer = undefined;
});

function startTestListener(overrides: Partial<DeviceOptions> = {}): DeviceServer {
  activeServer = startDeviceServer({
    host: "127.0.0.1",
    port: 0,
    authenticate: (token) => (token === "good-token" ? "sat-1" : null),
    onStage: () => {},
    ...TEST_CREDS,
    ...overrides,
  });
  return activeServer;
}

describe("board link relay over GET /device/link (k-boardlink-1)", () => {
  test("a: rejects missing/wrong tokens with 401 and rate-limits; valid token receives ready only after room connect and publish", async () => {
    // Purpose: verify bearer auth and rate limiting on GET /device/link and that ready waits until connect and publishMicrophone both resolve.
    const events: string[] = [];
    let releasePublish!: () => void;
    const publishGate = new Promise<void>((resolve) => {
      releasePublish = resolve;
    });
    const fake = createFakeRoom({
      onConnect: () => {
        events.push("connect");
      },
      onPublish: async () => {
        events.push("publish_start");
        await publishGate;
        events.push("publish_done");
      },
    });
    const server = startTestListener({ createBoardRoom: () => fake.room });

    for (let i = 0; i < 5; i++) {
      const res = await fetch(`http://127.0.0.1:${server.port}/device/link`, {
        headers: i === 0 ? {} : { authorization: "Bearer bad-token" },
      });
      expect(res.status).toBe(401);
    }
    const blocked = await fetch(`http://127.0.0.1:${server.port}/device/link`, {
      headers: { authorization: "Bearer good-token" },
    });
    expect(blocked.status).toBe(429);

    // Fresh server for the happy path so the limiter is clear.
    await activeServer?.stop(true);
    const server2 = startTestListener({ createBoardRoom: () => fake.room });
    const client = openClient(server2.port);
    let readyReceived = false;
    const readyPromise = client.nextMessage().then((msg) => {
      readyReceived = true;
      return msg;
    });

    await waitFor(() => events.includes("publish_start"));
    await Bun.sleep(20);
    expect(readyReceived).toBe(false);

    releasePublish();
    const first = await readyPromise;
    expect(first).toBe(JSON.stringify({ type: "ready" }));
    expect(events).toEqual(["connect", "publish_start", "publish_done"]);
    expect(fake.connectCalls).toHaveLength(1);
    expect(fake.connectCalls[0]?.autoSubscribe).toBe(true);
    expect(fake.publishedMicCount).toBe(1);
    client.ws.close();
    await client.closed;
  });

  test("b: forwards 640-byte PCM frames up in order, drops malformed binary lengths, and streams agent downlink frames as 640-byte messages", async () => {
    // Purpose: verify exact 640-byte binary framing up and down, bad-frame logging once, and ignoring non-agent tracks.
    const fake = createFakeRoom();
    const stages: Array<{ stage: string; fields?: Record<string, unknown> }> = [];
    const server = startTestListener({
      createBoardRoom: () => fake.room,
      onStage: (stage, fields) => stages.push({ stage, fields }),
    });
    const client = openClient(server.port);
    expect(await client.nextMessage()).toBe(JSON.stringify({ type: "ready" }));

    const f1 = makePcmFrame(10);
    const f2 = makePcmFrame(500);
    client.ws.send(f1);
    client.ws.send(new Uint8Array(100));
    client.ws.send(new Uint8Array(120));
    client.ws.send(f2);

    await waitFor(() => fake.capturedFrames.length === 2);
    expect(fake.capturedFrames[0]?.sampleRate).toBe(16000);
    expect(fake.capturedFrames[0]?.channels).toBe(1);
    expect(fake.capturedFrames[0]?.samplesPerChannel).toBe(320);
    expect(fake.capturedFrames[0]?.data[0]).toBe(10);
    expect(fake.capturedFrames[1]?.data[0]).toBe(500);
    expect(stages.filter((s) => s.stage === "board_link_bad_frame")).toEqual([
      { stage: "board_link_bad_frame", fields: { device: "sat-1", bytes: 100 } },
    ]);

    // Non-agent track is ignored; agent track frames arrive in order as 640-byte binary messages.
    let otherOpened = false;
    fake.emitTrackSubscribed(
      {
        openStream() {
          otherOpened = true;
          return new ReadableStream<AudioFrame>();
        },
      },
      "other-participant",
    );
    expect(otherOpened).toBe(false);

    let streamController!: ReadableStreamDefaultController<AudioFrame>;
    const agentTrack: BoardLinkAudioTrack = {
      openStream(opts) {
        expect(opts).toEqual({ sampleRate: 16000, numChannels: 1, frameSizeMs: 20 });
        return new ReadableStream<AudioFrame>({
          start(controller) {
            streamController = controller;
          },
        });
      },
    };
    fake.emitTrackSubscribed(agentTrack, AGENT_IDENTITY);
    const down1 = new Int16Array(320).fill(1234);
    const down2 = new Int16Array(320).fill(-4321);
    streamController.enqueue(new AudioFrame(down1, 16000, 1, 320));
    streamController.enqueue(new AudioFrame(down2, 16000, 1, 320));

    const msg1 = await client.nextMessage();
    const msg2 = await client.nextMessage();
    expect(msg1).toBeInstanceOf(Uint8Array);
    expect(msg2).toBeInstanceOf(Uint8Array);
    expect((msg1 as Uint8Array).byteLength).toBe(640);
    expect((msg2 as Uint8Array).byteLength).toBe(640);
    expect(new Int16Array((msg1 as Uint8Array).buffer)[0]).toBe(1234);
    expect(new Int16Array((msg2 as Uint8Array).buffer)[0]).toBe(-4321);

    fake.emitTrackUnsubscribed(agentTrack, AGENT_IDENTITY);
    client.ws.close();
    await client.closed;
  });

  test("c: forwards data packets with topic and payload both ways and filters non-agent downlink data", async () => {
    // Purpose: verify topic-agnostic bidirectional data forwarding and AGENT_IDENTITY filtering on downlink data.
    const fake = createFakeRoom();
    const server = startTestListener({ createBoardRoom: () => fake.room });
    const client = openClient(server.port);
    expect(await client.nextMessage()).toBe(JSON.stringify({ type: "ready" }));

    client.ws.send(JSON.stringify({ type: "data", topic: "ha.standby", payload: "idle" }));
    client.ws.send(JSON.stringify({ type: "data", topic: "ha.custom", payload: "hello" }));
    await waitFor(() => fake.publishedData.length === 2);
    expect(fake.publishedData).toEqual([
      { topic: "ha.standby", payload: "idle", reliable: true },
      { topic: "ha.custom", payload: "hello", reliable: true },
    ]);

    fake.emitData("ignored", "some-other-peer", "ha.speech");
    fake.emitData("cut", AGENT_IDENTITY, "ha.speech");
    const down = await client.nextMessage();
    expect(down).toBe(JSON.stringify({ type: "data", topic: "ha.speech", payload: "cut" }));

    client.ws.close();
    await client.closed;
  });

  test("d: forwards room RPCs (reply, application error 1500, timeout, and open-call rejection on close)", async () => {
    // Purpose: verify RPC method registration and every settlement path (ok, error, timeout, link close).
    const fake = createFakeRoom();
    const server = startTestListener({ createBoardRoom: () => fake.room });
    const client = openClient(server.port);
    expect(await client.nextMessage()).toBe(JSON.stringify({ type: "ready" }));

    expect(Array.from(fake.rpcHandlers.keys()).sort()).toEqual([CALL_RPC, TOOLS_RPC, WAKE_RPC_METHOD].sort());

    const invoke = (method: string, payload: string, responseTimeout = 2000) => {
      const handler = fake.rpcHandlers.get(method)!;
      return handler({
        requestId: "req-1",
        callerIdentity: AGENT_IDENTITY,
        payload,
        responseTimeout,
        method,
      });
    };

    // 1. Success reply
    const okCall = invoke(TOOLS_RPC, "");
    const okReq = JSON.parse((await client.nextMessage()) as string) as { type: string; id: number; method: string; payload: string };
    expect(okReq).toEqual({ type: "rpc", id: 1, method: TOOLS_RPC, payload: "" });
    client.ws.send(JSON.stringify({ type: "rpc_reply", id: okReq.id, payload: '{"tools":[]}' }));
    expect(await okCall).toBe('{"tools":[]}');

    // 2. Application error (code 1500)
    const errCall = invoke(CALL_RPC, '{"name":"status"}');
    const errReq = JSON.parse((await client.nextMessage()) as string) as { id: number };
    client.ws.send(JSON.stringify({ type: "rpc_reply", id: errReq.id, error: "busy" }));
    await expect(errCall).rejects.toThrow("busy");
    try {
      await errCall;
    } catch (error) {
      expect(error).toBeInstanceOf(RpcError);
      expect((error as RpcError).code).toBe(1500);
    }

    // 3. Timeout and late reply ignored
    const timeoutCall = invoke(WAKE_RPC_METHOD, "hi luka", 40);
    const timeoutReq = JSON.parse((await client.nextMessage()) as string) as { id: number };
    await expect(timeoutCall).rejects.toThrow("rpc timeout");
    client.ws.send(JSON.stringify({ type: "rpc_reply", id: timeoutReq.id, payload: "late" }));

    // 4. Open call rejects when client closes
    const openCall = invoke(CALL_RPC, '{"name":"volume"}', 5000);
    await client.nextMessage();
    client.ws.close();
    await expect(openCall).rejects.toThrow("board link closed");
    await client.closed;
  });

  test("d2: onLinkReady is told once, after ready and after the room handlers exist; its ask goes over the link and rejects once the link closed (d-toolsready-1)", async () => {
    // Purpose: the agent's room sees the board join before the relay answers ha.tools, so the tools are asked only from onLinkReady, over the socket.
    let fakeRoom: FakeRoomControl | undefined;
    const handlersAtConnect: boolean[] = [];
    const fake = createFakeRoom({ onConnect: () => { handlersAtConnect.push(fakeRoom!.rpcHandlers.has(TOOLS_RPC)); } });
    fakeRoom = fake;
    const ready: Array<{ device: string; ask: (method: string, payload: string, timeoutMs: number) => Promise<string> }> = [];
    const server = startTestListener({
      createBoardRoom: () => fake.room,
      onLinkReady: (device, ask) => { ready.push({ device, ask }); },
    });
    const client = openClient(server.port);
    expect(ready).toHaveLength(0);
    expect(await client.nextMessage()).toBe(JSON.stringify({ type: "ready" }));
    await waitFor(() => ready.length > 0);
    await Bun.sleep(20);

    expect(handlersAtConnect).toEqual([false]);
    expect(fake.rpcHandlers.has(TOOLS_RPC)).toBe(true);
    expect(ready).toHaveLength(1);
    expect(ready[0]!.device).toBe("sat-1");

    const asked = ready[0]!.ask(TOOLS_RPC, "", 1000);
    const request = JSON.parse((await client.nextMessage()) as string) as { type: string; id: number; method: string; payload: string };
    expect(request).toEqual({ type: "rpc", id: request.id, method: TOOLS_RPC, payload: "" });
    client.ws.send(JSON.stringify({ type: "rpc_reply", id: request.id, payload: '{"tools":[]}' }));
    expect(await asked).toBe('{"tools":[]}');

    client.ws.close();
    await client.closed;
    await waitFor(() => fake.disconnectedCount === 1);
    const late = await ready[0]!.ask(TOOLS_RPC, "", 1000).then(() => undefined, (error: unknown) => error);
    expect((late as RpcError).code).toBe(1503);
    expect(ready).toHaveLength(1);
  });

  test("e: client close disconnects room; room disconnect and agent leave close client with 1011", async () => {
    // Purpose: verify bidirectional lifecycle symmetry between the WebSocket link and the room relay.
    const fake1 = createFakeRoom();
    const server = startTestListener({ createBoardRoom: () => fake1.room });
    const c1 = openClient(server.port);
    expect(await c1.nextMessage()).toBe(JSON.stringify({ type: "ready" }));
    c1.ws.close();
    await c1.closed;
    await waitFor(() => fake1.disconnectedCount === 1);

    await activeServer?.stop(true);
    const fake2 = createFakeRoom();
    const server2 = startTestListener({ createBoardRoom: () => fake2.room });
    const c2 = openClient(server2.port);
    expect(await c2.nextMessage()).toBe(JSON.stringify({ type: "ready" }));
    fake2.emitDisconnected();
    expect((await c2.closed).code).toBe(1011);

    await activeServer?.stop(true);
    const fake3 = createFakeRoom();
    const server3 = startTestListener({ createBoardRoom: () => fake3.room });
    const c3 = openClient(server3.port);
    expect(await c3.nextMessage()).toBe(JSON.stringify({ type: "ready" }));
    fake3.emitParticipantDisconnected("other-peer");
    fake3.emitParticipantDisconnected(AGENT_IDENTITY);
    expect((await c3.closed).code).toBe(1011);
  });

  test("f: a second link for the same device closes the first with 1000 replaced and connects only after the first leaves", async () => {
    // Purpose: verify one-link-per-device replacement waits for the old relay's room disconnect before connecting the new relay.
    const timeline: string[] = [];
    let releaseFirstDisconnect!: () => void;
    const firstDisconnectGate = new Promise<void>((resolve) => {
      releaseFirstDisconnect = resolve;
    });
    const fake1 = createFakeRoom({
      onConnect: () => {
        timeline.push("room1_connect");
      },
      onDisconnect: async () => {
        timeline.push("room1_disconnect_start");
        await firstDisconnectGate;
        timeline.push("room1_disconnect_done");
      },
    });
    const fake2 = createFakeRoom({
      onConnect: () => {
        timeline.push("room2_connect");
      },
    });
    const rooms = [fake1.room, fake2.room];
    const server = startTestListener({ createBoardRoom: () => rooms.shift()! });

    const c1 = openClient(server.port);
    expect(await c1.nextMessage()).toBe(JSON.stringify({ type: "ready" }));

    const c2 = openClient(server.port);
    const c1Closed = await c1.closed;
    expect(c1Closed.code).toBe(1000);
    expect(c1Closed.reason).toBe("replaced");

    await waitFor(() => timeline.includes("room1_disconnect_start"));
    await Bun.sleep(20);
    expect(timeline).not.toContain("room2_connect");

    releaseFirstDisconnect();
    expect(await c2.nextMessage()).toBe(JSON.stringify({ type: "ready" }));
    expect(timeline).toEqual([
      "room1_connect",
      "room1_disconnect_start",
      "room1_disconnect_done",
      "room2_connect",
    ]);

    c2.ws.close();
    await c2.closed;
  });

  test("f2: closing or replacing a link mid-connect waits for connect to settle and then disconnects before the next relay joins", async () => {
    // Purpose: verify a link closed while rtc-node connect() is in flight leaves no ghost participant and blocks a replacing relay until real disconnect completes.
    let releaseConnect1!: () => void;
    const connectGate1 = new Promise<void>((resolve) => {
      releaseConnect1 = resolve;
    });
    const fake1 = createFakeRoom({
      onConnect: () => connectGate1,
    });
    const server1 = startTestListener({ createBoardRoom: () => fake1.room });
    const c1 = openClient(server1.port);
    await waitFor(() => fake1.connectCalls.length === 1);

    // Close the socket while connect() is still in flight; fake disconnect() is a no-op before connected.
    c1.ws.close();
    await c1.closed;
    await Bun.sleep(20);
    expect(fake1.isConnected).toBe(false);
    expect(fake1.disconnectedCount).toBe(0);

    // Once connect() completes, the relay must disconnect instead of leaving a ghost board in the room.
    releaseConnect1();
    await waitFor(() => fake1.disconnectedCount === 1);
    expect(fake1.isConnected).toBe(false);

    // Mid-connect replacement: second link must wait for first link's connect + real disconnect before joining.
    const timeline: string[] = [];
    let releaseConnectA!: () => void;
    let releaseDisconnectA!: () => void;
    const connectGateA = new Promise<void>((resolve) => {
      releaseConnectA = resolve;
    });
    const disconnectGateA = new Promise<void>((resolve) => {
      releaseDisconnectA = resolve;
    });
    const fakeA = createFakeRoom({
      onConnect: async () => {
        timeline.push("A_connect_start");
        await connectGateA;
        timeline.push("A_connect_done");
      },
      onDisconnect: async () => {
        timeline.push("A_disconnect_start");
        await disconnectGateA;
        timeline.push("A_disconnect_done");
      },
    });
    const fakeB = createFakeRoom({
      onConnect: () => {
        timeline.push("B_connect");
      },
    });
    const rooms = [fakeA.room, fakeB.room];
    await server1.stop(true);
    activeServer = undefined;
    const server2 = startTestListener({ createBoardRoom: () => rooms.shift()! });

    const a = openClient(server2.port);
    await waitFor(() => timeline.includes("A_connect_start"));

    const b = openClient(server2.port);
    const aClosed = await a.closed;
    expect(aClosed.code).toBe(1000);
    expect(aClosed.reason).toBe("replaced");
    await Bun.sleep(20);
    expect(timeline).not.toContain("B_connect");

    releaseConnectA();
    await waitFor(() => timeline.includes("A_disconnect_start"));
    await Bun.sleep(20);
    expect(timeline).not.toContain("B_connect");

    releaseDisconnectA();
    expect(await b.nextMessage()).toBe(JSON.stringify({ type: "ready" }));
    expect(timeline).toEqual([
      "A_connect_start",
      "A_connect_done",
      "A_disconnect_start",
      "A_disconnect_done",
      "B_connect",
    ]);
    expect(fakeA.isConnected).toBe(false);
    expect(fakeA.disconnectedCount).toBe(1);

    b.ws.close();
    await b.closed;
  });

  test("h: server stop closes links with 1001, awaits room leave, and bounds a stuck disconnect to 1 s", async () => {
    // Purpose: verify graceful stop closes links with 1001 before rtc-node disposal and never hangs past the 1 s cap.
    let releaseDisconnect!: () => void;
    const disconnectGate = new Promise<void>((resolve) => {
      releaseDisconnect = resolve;
    });
    const fake1 = createFakeRoom({
      onDisconnect: () => disconnectGate,
    });
    const server1 = startTestListener({ createBoardRoom: () => fake1.room });
    const c1 = openClient(server1.port);
    expect(await c1.nextMessage()).toBe(JSON.stringify({ type: "ready" }));

    let stopDone = false;
    const stopPromise = server1.stop(true).then(() => {
      stopDone = true;
    });
    const closed1 = await c1.closed;
    expect(closed1.code).toBe(1001);
    await Bun.sleep(20);
    expect(stopDone).toBe(false);
    releaseDisconnect();
    await stopPromise;
    activeServer = undefined;
    expect(stopDone).toBe(true);

    // Stuck room disconnect must still finish within ~1 s.
    const stuckFake = createFakeRoom({
      onDisconnect: () => new Promise<void>(() => {}),
    });
    const server2 = startTestListener({ createBoardRoom: () => stuckFake.room });
    const c2 = openClient(server2.port);
    expect(await c2.nextMessage()).toBe(JSON.stringify({ type: "ready" }));

    const t0 = Date.now();
    await server2.stop(true);
    activeServer = undefined;
    const elapsed = Date.now() - t0;
    expect((await c2.closed).code).toBe(1001);
    expect(elapsed).toBeGreaterThanOrEqual(900);
    expect(elapsed).toBeLessThan(1800);
  });

  test("defaults: mintBoardToken and createRtcBoardLinkRoom construct safely without network (T13)", async () => {
    // Purpose: exercise the production token helper and default room adapter construction without opening network sockets.
    const creds = readBoardLivekitCredentials(TEST_CREDS);
    expect(creds).not.toBeNull();
    const minted = await mintBoardToken(creds!, "desk");
    expect(minted.url).toBe("ws://127.0.0.1:7880");
    expect(minted.token.split(".")).toHaveLength(3);

    const rtcRoom = createRtcBoardLinkRoom();
    expect(typeof rtcRoom.connect).toBe("function");
    expect(typeof rtcRoom.disconnect).toBe("function");
    expect(typeof rtcRoom.publishMicrophone).toBe("function");
  });

  test("641-byte 0x52 frame and record text are ignored on the gateway link and bad frame is logged once (k-vnotes-2)", async () => {
    // Purpose: proves after recording leaves the gateway, a 641-byte 0x52 frame reaches neither the room nor anything else and logs board_link_bad_frame once, and `record` text is ignored and not published.
    const fake = createFakeRoom();
    const stages: Array<{ stage: string; fields: Record<string, unknown> }> = [];

    const server = startTestListener({
      createBoardRoom: () => fake.room,
      onStage: (stage, fields = {}) => stages.push({ stage, fields }),
    });

    const client = openClient(server.port);
    expect(await client.nextMessage()).toBe(JSON.stringify({ type: "ready" }));

    // `record` text is an unknown type on the gateway link and is ignored.
    client.ws.send(JSON.stringify({ type: "record", on: true, by: "button" }));

    // 641-byte message starting with 0x52 is dropped as a bad frame, logged once, and never enters the room.
    const tagged = new Uint8Array(641);
    tagged[0] = 0x52;
    tagged.set(makePcmFrame(100), 1);
    client.ws.send(tagged);
    client.ws.send(tagged);
    await waitFor(() => stages.some((s) => s.stage === "board_link_bad_frame"));

    // A normal 640-byte room frame still reaches the room after bad frames and unknown text.
    client.ws.send(makePcmFrame(200));
    await waitFor(() => fake.capturedFrames.length === 1);

    expect(fake.capturedFrames).toHaveLength(1);
    expect(fake.publishedData).toEqual([]);
    const badFrames = stages.filter((s) => s.stage === "board_link_bad_frame");
    expect(badFrames).toHaveLength(1);
    expect(badFrames[0]!.fields).toEqual({ device: "sat-1", bytes: 641 });

    client.ws.close();
    await client.closed;
  });
});

describe("the hub's own call and linked list (k-otapath-1)", () => {
  test("e: call sends an rpc on the socket and settles with the reply; linked lists a device only after ready", async () => {
    // Purpose: verify hub.call (reply, error answer, no relay) and that linked() waits for the relay's `ready`.
    let releasePublish!: () => void;
    const gate = new Promise<void>((resolve) => {
      releasePublish = resolve;
    });
    const gated = createFakeRoom({ onPublish: () => gate });
    const hub = createBoardLinkHub({
      credentials: () => readBoardLivekitCredentials(TEST_CREDS),
      createRoom: () => gated.room,
      onStage: () => {},
    });
    const sent: string[] = [];
    const socket = { send: (data: string | Uint8Array) => void sent.push(String(data)), close: () => {} };

    await expect(hub.call("sat-1", "update", "{}", 1000)).rejects.toThrow("board link closed");
    hub.open(socket, "sat-1");
    await waitFor(() => gated.publishedMicCount === 1);
    expect(hub.linked()).toEqual([]);
    releasePublish();
    await waitFor(() => sent.includes(JSON.stringify({ type: "ready" })));
    expect(hub.linked()).toEqual(["sat-1"]);

    const ok = hub.call("sat-1", "update", '{"image":"abc"}', 1000);
    expect(JSON.parse(sent[sent.length - 1]!)).toEqual({ type: "rpc", id: 1, method: "update", payload: '{"image":"abc"}' });
    hub.message(socket, JSON.stringify({ type: "rpc_reply", id: 1, payload: '{"installed":"abc"}' }));
    expect(await ok).toBe('{"installed":"abc"}');

    const bad = hub.call("sat-1", "update", "{}", 1000);
    hub.message(socket, JSON.stringify({ type: "rpc_reply", id: 2, error: "recording" }));
    await expect(bad).rejects.toThrow("recording");
    await bad.catch((error) => expect((error as RpcError).code).toBe(1500));

    hub.close(socket, 1000, "bye");
    expect(hub.linked()).toEqual([]);
    await hub.closeAll();
  });

  test("handles WKV1 wake-verify frames locally without publishing audio to the LiveKit room", async () => {
    // Purpose: verify WKV1 binary frames invoke verifyWake, reply with wake_verify_result, log wake_verify, and never forward audio into LiveKit.
    const fake = createFakeRoom();
    const stages: Array<{ stage: string; fields?: Record<string, unknown> }> = [];
    const replies = [true, false];
    let seenSamples = 0;
    const hub = createBoardLinkHub({
      credentials: () => readBoardLivekitCredentials(TEST_CREDS),
      createRoom: () => fake.room,
      onStage: (stage, fields) => stages.push({ stage, fields }),
      verifyWake: {
        verify(pcm) {
          seenSamples = pcm.length;
          return { accept: replies.shift() ?? false, keyword: "HI_LUKA", ms: 18 };
        },
      },
    });
    const sent: string[] = [];
    const socket = { send: (data: string | Uint8Array) => void sent.push(String(data)), close: () => {} };
    hub.open(socket, "sat-1");
    await waitFor(() => sent.includes(JSON.stringify({ type: "ready" })));

    const makeWkv = (id: number, samples: number) => {
      const buf = new Uint8Array(WAKE_VERIFY_HEADER_BYTES + samples * 2);
      buf.set(WAKE_VERIFY_MAGIC, 0);
      new DataView(buf.buffer).setUint32(4, id, true);
      return buf;
    };

    hub.message(socket, makeWkv(7, 8000));
    expect(seenSamples).toBe(8000);
    expect(JSON.parse(sent[sent.length - 1]!)).toEqual({ type: "wake_verify_result", id: 7, accept: true });

    hub.message(socket, makeWkv(8, 8000));
    expect(JSON.parse(sent[sent.length - 1]!)).toEqual({ type: "wake_verify_result", id: 8, accept: false });

    const beforeBad = sent.length;
    hub.message(socket, makeWkv(9, 10));
    expect(sent.length).toBe(beforeBad);
    expect(stages.some((s) => s.stage === "wake_verify_bad_frame")).toBe(true);
    expect(fake.capturedFrames.length).toBe(0);

    await hub.closeAll();

    // When verifyWake is omitted, WKV1 frames fail open (accept: true, bypass: 1) without touching LiveKit.
    const bypassStages: Array<{ stage: string; fields?: Record<string, unknown> }> = [];
    const bypassHub = createBoardLinkHub({
      credentials: () => readBoardLivekitCredentials(TEST_CREDS),
      createRoom: () => fake.room,
      onStage: (stage, fields) => bypassStages.push({ stage, fields }),
    });
    const bypassSent: string[] = [];
    const bypassSocket = { send: (data: string | Uint8Array) => void bypassSent.push(String(data)), close: () => {} };
    bypassHub.open(bypassSocket, "sat-2");
    await waitFor(() => bypassSent.includes(JSON.stringify({ type: "ready" })));
    bypassHub.message(bypassSocket, makeWkv(11, 8000));
    expect(JSON.parse(bypassSent[bypassSent.length - 1]!)).toEqual({ type: "wake_verify_result", id: 11, accept: true });
    expect(bypassStages.find((s) => s.stage === "wake_verify")?.fields).toMatchObject({ id: 11, accept: 1, bypass: 1 });
    expect(fake.capturedFrames.length).toBe(0);
    await bypassHub.closeAll();
  });
});
