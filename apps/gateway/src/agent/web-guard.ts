// The network guard of `web_fetch` (k-webtools-1): a url may name only a public http(s) host. The
// host refuses loopback, private, link-local and metadata, carrier-grade NAT, unique-local,
// unspecified, multicast and IPv4-mapped addresses, and every name that resolves to one, so a fetch
// (or a redirect) never reaches the owner's own machine or LAN. Safety only: it never judges what a
// public page says. Callers: `agent/web-tools.ts` (the first url and every redirect hop). A test
// replaces DNS through `resolve`.

import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

/** The addresses a host name resolves to. */
export type Resolve = (host: string) => Promise<string[]>;
export type GuardResult = { ok: true; url: URL } | { ok: false; reason: string };

/** Host names that are local by name; must not match a public name that merely contains "local". */
const LOCAL_NAME = /(^|\.)(localhost|local|internal)$/i;

const realResolve: Resolve = async (host) => (await lookup(host, { all: true, verbatim: true })).map((entry) => entry.address);

/** The four octets of a dotted IPv4 address, or undefined. */
function ipv4(address: string): number[] | undefined {
  const parts = address.split(".");
  if (parts.length !== 4 || !parts.every((part) => /^\d{1,3}$/.test(part))) return undefined;
  const octets = parts.map(Number);
  return octets.every((octet) => octet <= 255) ? octets : undefined;
}

function blockedV4([a, b]: number[]): boolean {
  return a === 0 || a === 10 || a === 127 || a! >= 224
    || (a === 100 && b! >= 64 && b! <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b! >= 16 && b! <= 31)
    || (a === 192 && b === 168);
}

/** The eight 16-bit groups of an IPv6 address (an IPv4 tail counts as two), or undefined. */
function ipv6(address: string): number[] | undefined {
  let text = address.replace(/%.*$/, "");
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(text)?.[1];
  if (tail !== undefined) {
    const octets = ipv4(tail);
    if (octets === undefined) return undefined;
    text = text.slice(0, -tail.length) + `${((octets[0]! << 8) | octets[1]!).toString(16)}:${((octets[2]! << 8) | octets[3]!).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const side = (part: string) => (part === "" ? [] : part.split(":"));
  const head = side(halves[0]!);
  const rest = halves.length === 2 ? side(halves[1]!) : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return undefined;
  const groups = [...head, ...Array<string>(fill).fill("0"), ...rest];
  if (!groups.every((group) => /^[0-9a-f]{1,4}$/i.test(group))) return undefined;
  return groups.map((group) => parseInt(group, 16));
}

/** True for an address no web fetch may reach; an unparsable address counts as blocked. */
export function isBlockedAddress(address: string): boolean {
  const v4 = ipv4(address);
  if (v4 !== undefined) return blockedV4(v4);
  const v6 = ipv6(address);
  if (v6 === undefined) return true;
  const [first] = v6;
  // ::/96 holds :: and ::1; ::ffff:0:0/96 is an IPv4 address in IPv6 dress.
  if (v6.slice(0, 5).every((group) => group === 0) && (v6[5] === 0 || v6[5] === 0xffff)) return true;
  return (first! & 0xffc0) === 0xfe80 || (first! & 0xfe00) === 0xfc00 || (first! & 0xff00) === 0xff00;
}

/** Whether a url may be fetched. The refusal names the host only, never the path, query or credentials. */
export async function guardUrl(rawUrl: string, options: { resolve?: Resolve } = {}): Promise<GuardResult> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "the url is not valid." };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return { ok: false, reason: "only http and https urls are allowed." };
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const refused = { ok: false, reason: `${host} is a local or private address.` } as const;
  if (host === "" || LOCAL_NAME.test(host)) return refused;
  if (isIP(host) !== 0) return isBlockedAddress(host) ? refused : { ok: true, url };
  let addresses: string[];
  try {
    addresses = await (options.resolve ?? realResolve)(host);
  } catch {
    return { ok: false, reason: `${host} could not be resolved.` };
  }
  if (addresses.length === 0) return { ok: false, reason: `${host} could not be resolved.` };
  return addresses.some(isBlockedAddress) ? refused : { ok: true, url };
}
