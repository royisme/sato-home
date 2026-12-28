// A relay peer: joins a room on the blind relay, exchanges X25519 public keys with the other peer and then sends
// and receives only AES-256-GCM envelopes. It never logs keys, secrets or payloads.
import { createCipherSession, deriveSessionKeys, generateKeyPair, type CipherSession, type RelayRole } from "./crypto.ts";

export type RelayPeerOptions = { url: string; roomId: string; role: RelayRole; token: string };

export type RelayPeer = {
  /** Resolves once both public keys are exchanged and the session keys exist. */
  ready: Promise<void>;
  send(payload: string | Uint8Array): void;
  onMessage(handler: (payload: Uint8Array) => void): void;
  /** Called for a frame that fails to parse, authenticate or is replayed; the frame is dropped. */
  onError(handler: (error: Error) => void): void;
  nextMessage(timeoutMs: number): Promise<Uint8Array>;
  close(): void;
};

type Waiter = { resolve: (payload: Uint8Array) => void; reject: (error: Error) => void; timer: Timer };

/** The handshake frame: the sender's raw public key. */
export function helloFrame(publicKey: string): string {
  return JSON.stringify({ t: "hello", v: 1, pub: publicKey });
}

/** An application frame: one encrypted envelope. */
export function dataFrame(envelope: object): string {
  return JSON.stringify({ t: "msg", ...envelope });
}

function parse(data: unknown): Record<string, unknown> {
  if (typeof data !== "string") throw new Error("relay: unexpected binary frame");
  const value: unknown = JSON.parse(data);
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("relay: bad frame");
  return value as Record<string, unknown>;
}

export function connectRelayPeer(options: RelayPeerOptions): RelayPeer {
  const { url, roomId, role, token } = options;
  const query = new URLSearchParams({ room: roomId, role, token });
  const ws = new WebSocket(`${url}?${query.toString()}`);
  const own = generateKeyPair();
  let peerKey: string | undefined;
  let session: CipherSession | undefined;
  let closed = false;
  const handlers: ((payload: Uint8Array) => void)[] = [];
  const errorHandlers: ((error: Error) => void)[] = [];
  const queue: Uint8Array[] = [];
  const waiters: Waiter[] = [];

  let settleReady: { resolve: () => void; reject: (error: Error) => void } | undefined;
  const ready = new Promise<void>((resolve, reject) => {
    settleReady = { resolve, reject };
  });
  ready.catch(() => undefined);

  const fail = (error: Error) => {
    for (const handler of errorHandlers) handler(error);
  };

  const deliver = (payload: Uint8Array) => {
    const waiter = waiters.shift();
    if (waiter) {
      clearTimeout(waiter.timer);
      waiter.resolve(payload);
    } else if (handlers.length > 0) {
      for (const handler of handlers) handler(payload);
    } else {
      queue.push(payload);
    }
  };

  const shutdown = (reason: string) => {
    if (closed) return;
    closed = true;
    const error = new Error(`relay: ${reason}`);
    settleReady?.reject(error);
    for (const waiter of waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  };

  ws.addEventListener("open", () => ws.send(helloFrame(own.publicKey)));
  ws.addEventListener("close", () => shutdown("connection closed"));
  ws.addEventListener("error", () => shutdown("connection failed"));
  ws.addEventListener("message", (event) => {
    let frame: Record<string, unknown>;
    try {
      frame = parse(event.data);
    } catch (error) {
      fail(error instanceof Error ? error : new Error("relay: bad frame"));
      return;
    }
    if (frame.t === "hello") {
      if (frame.v !== 1 || typeof frame.pub !== "string") return fail(new Error("relay: bad hello"));
      if (peerKey !== undefined) {
        if (frame.pub !== peerKey) fail(new Error("relay: peer key changed"));
        return;
      }
      try {
        session = createCipherSession(deriveSessionKeys(own.privateKey, frame.pub, roomId, role), roomId);
      } catch (error) {
        return fail(error instanceof Error ? error : new Error("relay: bad hello"));
      }
      peerKey = frame.pub;
      // Our first hello was dropped if the peer joined after it; send it once more.
      ws.send(helloFrame(own.publicKey));
      settleReady?.resolve();
      return;
    }
    if (frame.t !== "msg") return fail(new Error("relay: unknown frame"));
    if (!session) return fail(new Error("relay: message before handshake"));
    try {
      deliver(session.decrypt(frame));
    } catch (error) {
      fail(error instanceof Error ? error : new Error("relay: rejected frame"));
    }
  });

  return {
    ready,
    send(payload) {
      if (!session || closed) throw new Error("relay: not ready");
      ws.send(dataFrame(session.encrypt(payload)));
    },
    onMessage(handler) {
      handlers.push(handler);
      for (const payload of queue.splice(0)) handler(payload);
    },
    onError(handler) {
      errorHandlers.push(handler);
    },
    nextMessage(timeoutMs) {
      const queued = queue.shift();
      if (queued) return Promise.resolve(queued);
      if (closed) return Promise.reject(new Error("relay: connection closed"));
      return new Promise((resolve, reject) => {
        const waiter: Waiter = {
          resolve,
          reject,
          timer: setTimeout(() => {
            waiters.splice(waiters.indexOf(waiter), 1);
            reject(new Error("relay: timed out waiting for a message"));
          }, timeoutMs),
        };
        waiters.push(waiter);
      });
    },
    close() {
      shutdown("closed");
      ws.close(1000);
    },
  };
}
