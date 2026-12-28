// Proves the relay seam: X25519/HKDF/AES-256-GCM envelopes reject tampering, wrong rooms and replays, and the blind
// WebSocket relay pairs peers by token, forwards only ciphertext and drops oversized frames (loopback only).
import { afterEach, describe, expect, test } from "bun:test";
import { connectRelayPeer, dataFrame, helloFrame, type RelayPeer } from "./client.ts";
import { createCipherSession, deriveSessionKeys, generateKeyPair, type Envelope } from "./crypto.ts";
import { startRelayServer, type InspectedFrame, type RelayServer } from "./server.ts";

const ROOM = "room-1";
const TOKEN = "pairing-token-for-tests";
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

function pair(room = ROOM) {
  const host = generateKeyPair();
  const client = generateKeyPair();
  const hostKeys = deriveSessionKeys(host.privateKey, client.publicKey, room, "host");
  const clientKeys = deriveSessionKeys(client.privateKey, host.publicKey, room, "client");
  return { host, client, hostKeys, clientKeys };
}

function flip(b64: string): string {
  const bytes = Buffer.from(b64, "base64url");
  bytes[0] ^= 1;
  return bytes.toString("base64url");
}

describe("relay crypto", () => {
  test("round-trips text and bytes in both directions", () => {
    const { hostKeys, clientKeys } = pair();
    const h = createCipherSession(hostKeys, ROOM);
    const c = createCipherSession(clientKeys, ROOM);
    expect(text(c.decrypt(h.encrypt("hello client")))).toBe("hello client");
    expect(text(h.decrypt(c.encrypt(new TextEncoder().encode("hello host"))))).toBe("hello host");
    const first = h.encrypt("a");
    const second = h.encrypt("b");
    expect([first.seq, second.seq]).toEqual([2, 3]);
    expect(first.iv).not.toBe(second.iv);
  });

  test("derives distinct keys per direction", () => {
    const { hostKeys, clientKeys } = pair();
    expect(hostKeys.sendKey.equals(hostKeys.recvKey)).toBe(false);
    expect(hostKeys.sendKey.equals(clientKeys.recvKey)).toBe(true);
    expect(hostKeys.recvKey.equals(clientKeys.sendKey)).toBe(true);
    // A frame the host sent cannot be fed back to the host as if the client sent it.
    const h = createCipherSession(hostKeys, ROOM);
    expect(() => createCipherSession(hostKeys, ROOM).decrypt(h.encrypt("reflected"))).toThrow();
  });

  test("rejects a changed ciphertext, tag, iv or seq", () => {
    const { hostKeys, clientKeys } = pair();
    const h = createCipherSession(hostKeys, ROOM);
    const env = h.encrypt("secret");
    const variants: Envelope[] = [
      { ...env, ct: flip(env.ct) },
      { ...env, tag: flip(env.tag) },
      { ...env, iv: flip(env.iv) },
      { ...env, seq: env.seq + 1 },
    ];
    for (const bad of variants) expect(() => createCipherSession(clientKeys, ROOM).decrypt(bad)).toThrow();
    expect(() => createCipherSession(clientKeys, ROOM).decrypt({ ...env, v: 2 })).toThrow("version");
    expect(text(createCipherSession(clientKeys, ROOM).decrypt(env))).toBe("secret");
  });

  test("rejects a replayed or older seq and keeps working after", () => {
    const { hostKeys, clientKeys } = pair();
    const h = createCipherSession(hostKeys, ROOM);
    const c = createCipherSession(clientKeys, ROOM);
    const one = h.encrypt("one");
    const two = h.encrypt("two");
    expect(text(c.decrypt(two))).toBe("two");
    expect(() => c.decrypt(two)).toThrow("replayed");
    expect(() => c.decrypt(one)).toThrow("replayed");
    expect(text(c.decrypt(h.encrypt("three")))).toBe("three");
  });

  test("rejects a frame from another room", () => {
    const host = generateKeyPair();
    const client = generateKeyPair();
    const h = createCipherSession(deriveSessionKeys(host.privateKey, client.publicKey, "room-a", "host"), "room-a");
    const sameKeysOtherRoom = createCipherSession(
      deriveSessionKeys(client.privateKey, host.publicKey, "room-a", "client"),
      "room-b",
    );
    const otherKeys = createCipherSession(
      deriveSessionKeys(client.privateKey, host.publicKey, "room-b", "client"),
      "room-b",
    );
    const env = h.encrypt("for room a");
    expect(() => sameKeysOtherRoom.decrypt(env)).toThrow();
    expect(() => otherKeys.decrypt(env)).toThrow();
  });

  test("rejects a malformed or low-order public key", () => {
    const own = generateKeyPair();
    expect(() => deriveSessionKeys(own.privateKey, "short", ROOM, "host")).toThrow();
    const zero = Buffer.alloc(32).toString("base64url");
    expect(() => deriveSessionKeys(own.privateKey, zero, ROOM, "host")).toThrow();
  });
});

describe("relay over WebSocket", () => {
  let server: RelayServer | undefined;
  const peers: RelayPeer[] = [];
  const sockets: WebSocket[] = [];

  afterEach(async () => {
    for (const p of peers.splice(0)) p.close();
    for (const s of sockets.splice(0)) s.close();
    await server?.stop();
    server = undefined;
  });

  function start(maxFrameBytes?: number) {
    const seen: InspectedFrame[] = [];
    server = startRelayServer({ port: 0, tokens: { [ROOM]: TOKEN }, maxFrameBytes, onInspect: (f) => seen.push(f) });
    return { relay: server, seen };
  }

  function peer(url: string, role: "host" | "client") {
    const p = connectRelayPeer({ url, roomId: ROOM, role, token: TOKEN });
    peers.push(p);
    return p;
  }

  function raw(url: string, role: "host" | "client", token = TOKEN) {
    const ws = new WebSocket(`${url}?room=${ROOM}&role=${role}&token=${encodeURIComponent(token)}`);
    sockets.push(ws);
    const inbox: string[] = [];
    ws.addEventListener("message", (e) => inbox.push(String(e.data)));
    const opened = new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", () => reject(new Error("socket failed")));
    });
    const closed = new Promise<number>((resolve) => ws.addEventListener("close", (e) => resolve(e.code)));
    return { ws, inbox, opened, closed };
  }

  async function until(check: () => boolean, ms = 2000) {
    const end = Date.now() + ms;
    while (!check()) {
      if (Date.now() > end) throw new Error("condition not met in time");
      await Bun.sleep(5);
    }
  }

  test("pairs host and client, exchanges messages, and forwards only ciphertext", async () => {
    const { relay, seen } = start();
    const host = peer(relay.url, "host");
    const client = peer(relay.url, "client");
    await Promise.all([host.ready, client.ready]);
    const secretToClient = "top-secret-from-host-7f3a";
    const secretToHost = "top-secret-from-client-91bd";
    host.send(secretToClient);
    expect(text(await client.nextMessage(2000))).toBe(secretToClient);
    client.send(secretToHost);
    expect(text(await host.nextMessage(2000))).toBe(secretToHost);
    const received: string[] = [];
    client.onMessage((p) => received.push(text(p)));
    host.send("second");
    await until(() => received.length === 1);
    expect(received).toEqual(["second"]);

    const frames = seen.map((f) => (typeof f.data === "string" ? f.data : text(f.data)));
    expect(frames.some((f) => f.includes('"t":"msg"'))).toBe(true);
    for (const f of frames) {
      expect(f).not.toContain(secretToClient);
      expect(f).not.toContain(secretToHost);
      expect(f).not.toContain("second");
      expect(f).not.toContain(Buffer.from(secretToClient).toString("base64url"));
    }
  });

  test("rejects a wrong pairing token and an unknown room", async () => {
    const { relay } = start();
    const http = relay.url.replace("ws://", "http://");
    expect((await fetch(`${http}?room=${ROOM}&role=host&token=wrong`)).status).toBe(403);
    expect((await fetch(`${http}?room=other&role=host&token=${TOKEN}`)).status).toBe(403);
    const bad = raw(relay.url, "host", "wrong");
    await expect(bad.opened).rejects.toThrow();
  });

  test("allows one host per room", async () => {
    const { relay } = start();
    const first = raw(relay.url, "host");
    await first.opened;
    const http = relay.url.replace("ws://", "http://");
    expect((await fetch(`${http}?room=${ROOM}&role=host&token=${TOKEN}`)).status).toBe(409);
  });

  test("closes a socket that sends an oversized frame and forwards nothing of it", async () => {
    const { relay, seen } = start(1024);
    const client = raw(relay.url, "client");
    const sender = raw(relay.url, "host");
    await Promise.all([client.opened, sender.opened]);
    sender.ws.send("x".repeat(4096));
    expect(await sender.closed).toBe(1009);
    await Bun.sleep(50);
    expect(seen).toEqual([]);
    expect(client.inbox).toEqual([]);
  });

  test("the receiver drops a replayed frame injected on the wire", async () => {
    const { relay } = start();
    const client = peer(relay.url, "client");
    const errors: string[] = [];
    client.onError((e) => errors.push(e.message));
    // The host side is driven by hand so the test can put a captured frame on the wire again.
    const host = raw(relay.url, "host");
    const own = generateKeyPair();
    await host.opened;
    host.ws.send(helloFrame(own.publicKey));
    await until(() => host.inbox.some((f) => f.includes('"hello"')));
    const hello = JSON.parse(host.inbox.find((f) => f.includes('"hello"')) ?? "{}");
    const session = createCipherSession(deriveSessionKeys(own.privateKey, hello.pub, ROOM, "host"), ROOM);
    await client.ready;

    const frame = dataFrame(session.encrypt("pay once"));
    host.ws.send(frame);
    expect(text(await client.nextMessage(2000))).toBe("pay once");
    host.ws.send(frame);
    await expect(client.nextMessage(200)).rejects.toThrow("timed out");
    expect(errors.some((m) => m.includes("replayed"))).toBe(true);
    host.ws.send(dataFrame(session.encrypt("next")));
    expect(text(await client.nextMessage(2000))).toBe("next");
  });
});
