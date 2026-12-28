// End-to-end crypto for the relay: X25519 key agreement, HKDF-SHA256 directional keys and AES-256-GCM
// envelopes with a strictly increasing sequence number, so the relay in between only ever sees ciphertext.
import {
  createCipheriv,
  createDecipheriv,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  type KeyObject,
} from "node:crypto";

export type RelayRole = "host" | "client";
export type Direction = "h2c" | "c2h";

export type RelayKeyPair = { publicKey: string; privateKey: KeyObject };

export type SessionKeys = {
  sendKey: Buffer;
  recvKey: Buffer;
  sendDir: Direction;
  recvDir: Direction;
};

export type Envelope = { v: 1; seq: number; iv: string; tag: string; ct: string };

export type CipherSession = {
  encrypt(plaintext: string | Uint8Array): Envelope;
  decrypt(envelope: unknown): Uint8Array;
};

// The fixed DER prefix of an X25519 SubjectPublicKeyInfo; the raw 32-byte key follows it.
const SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** A new X25519 key pair; the public key is exported as base64url of its raw 32 bytes. */
export function generateKeyPair(): RelayKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  return { publicKey: exportPublicKey(publicKey), privateKey };
}

/** The raw 32-byte public key as base64url. */
export function exportPublicKey(key: KeyObject): string {
  const der = key.export({ format: "der", type: "spki" });
  return der.subarray(der.length - KEY_BYTES).toString("base64url");
}

/** Imports a base64url raw X25519 public key; throws on a wrong length. */
export function importPublicKey(raw: string): KeyObject {
  const bytes = Buffer.from(raw, "base64url");
  if (bytes.length !== KEY_BYTES || bytes.toString("base64url") !== raw) throw new Error("relay: bad public key");
  return createPublicKey({ key: Buffer.concat([SPKI_PREFIX, bytes]), format: "der", type: "spki" });
}

function directionKey(shared: Buffer, roomId: string, dir: Direction): Buffer {
  return Buffer.from(hkdfSync("sha256", shared, Buffer.from(roomId, "utf8"), `homeagent-relay v1 ${dir}`, KEY_BYTES));
}

/** ECDH with the peer, then one HKDF key per direction, so the two directions never share a key and nonce space. */
export function deriveSessionKeys(
  ownPrivateKey: KeyObject,
  peerPublicKey: string | KeyObject,
  roomId: string,
  role: RelayRole,
): SessionKeys {
  const publicKey = typeof peerPublicKey === "string" ? importPublicKey(peerPublicKey) : peerPublicKey;
  const shared = diffieHellman({ privateKey: ownPrivateKey, publicKey });
  // A low-order peer key gives an all-zero secret that anyone can compute.
  if (shared.every((b) => b === 0)) throw new Error("relay: degenerate shared secret");
  const h2c = directionKey(shared, roomId, "h2c");
  const c2h = directionKey(shared, roomId, "c2h");
  shared.fill(0);
  return role === "host"
    ? { sendKey: h2c, recvKey: c2h, sendDir: "h2c", recvDir: "c2h" }
    : { sendKey: c2h, recvKey: h2c, sendDir: "c2h", recvDir: "h2c" };
}

function aad(roomId: string, dir: Direction, seq: number): Buffer {
  return Buffer.from(JSON.stringify(["homeagent-relay", 1, roomId, dir, seq]), "utf8");
}

function field(value: unknown, bytes?: number): Buffer {
  if (typeof value !== "string") throw new Error("relay: bad envelope");
  const out = Buffer.from(value, "base64url");
  if (out.toString("base64url") !== value || (bytes !== undefined && out.length !== bytes)) {
    throw new Error("relay: bad envelope");
  }
  return out;
}

/** Encrypts outgoing and decrypts incoming envelopes; an incoming seq must exceed every seq accepted before it. */
export function createCipherSession(keys: SessionKeys, roomId: string): CipherSession {
  let sendSeq = 0;
  let lastReceivedSeq = 0;
  return {
    encrypt(plaintext) {
      sendSeq += 1;
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv("aes-256-gcm", keys.sendKey, iv);
      cipher.setAAD(aad(roomId, keys.sendDir, sendSeq));
      const body = typeof plaintext === "string" ? Buffer.from(plaintext, "utf8") : plaintext;
      const ct = Buffer.concat([cipher.update(body), cipher.final()]);
      return {
        v: 1,
        seq: sendSeq,
        iv: iv.toString("base64url"),
        tag: cipher.getAuthTag().toString("base64url"),
        ct: ct.toString("base64url"),
      };
    },
    decrypt(envelope) {
      if (typeof envelope !== "object" || envelope === null) throw new Error("relay: bad envelope");
      const e = envelope as Record<string, unknown>;
      if (e.v !== 1) throw new Error("relay: unsupported envelope version");
      const seq = e.seq;
      if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1) throw new Error("relay: bad envelope");
      if (seq <= lastReceivedSeq) throw new Error("relay: replayed or out-of-order frame");
      const decipher = createDecipheriv("aes-256-gcm", keys.recvKey, field(e.iv, IV_BYTES));
      decipher.setAAD(aad(roomId, keys.recvDir, seq));
      decipher.setAuthTag(field(e.tag, TAG_BYTES));
      // final() throws on a wrong key, room, direction, seq or any changed byte.
      const out = Buffer.concat([decipher.update(field(e.ct)), decipher.final()]);
      lastReceivedSeq = seq;
      return new Uint8Array(out);
    },
  };
}
