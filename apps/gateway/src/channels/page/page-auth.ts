// Controlled remote web access, HttpOnly session authentication and single-use mobile magic links
// (k-proactive-1):
// - Captures the effective bind once at startup (`loopback` -> `127.0.0.1`, `tailscale` -> `127.0.0.1`
//   plus the Mac's Tailscale IPv4 in `100.64.0.0/10`, `lan` -> `0.0.0.0`). A non-loopback bind without
//   `HOMEAGENT_WEB_PASSWORD` or without a Tailscale interface stays on `127.0.0.1` and logs why.
// - Once listening beyond `127.0.0.1`, login remains mandatory for the lifetime of the listener,
//   regardless of later runtime edits to `config.json`.
// - "Local" privileges (`/healthz` without session, CLI `door.token` on `/input`, `/device/`,
//   `/board/update`) are decided strictly from the socket peer address (`serve.requestIP`), never from
//   the client-supplied `Host` header. `Host` and `Origin` checks remain in force against DNS rebinding.
// - Failed password attempts are rate-limited per peer IP in a bounded table so another device on the
//   network cannot lock the owner out.
//
// Callers: `channels/page/gateway.ts`, tests.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { networkInterfaces } from "node:os";
import type { Stage } from "../../ops/log";
import { loginHtml } from "./page-login-html";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const SESSION_COOKIE = "ha_session";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAGIC_TTL_MS = 10 * 60 * 1000;
const MAX_SESSIONS = 64;
const MAX_MAGIC_CODES = 32;
const RATE_WINDOW_MS = 10 * 60 * 1000;
const MAX_FAILED_ATTEMPTS = 5;
/** Upper bound on distinct peer addresses tracked in the failed-login table. */
const MAX_FAILED_PEERS = 256;

export type WebBindMode = "loopback" | "tailscale" | "lan";

export type RequestIpReader = {
  requestIP(request: Request): { address: string } | null;
};

export type WebAuthConfig = {
  bind(): WebBindMode;
  allowedHosts(): readonly string[];
  publicUrl(): string;
  password(): string | undefined;
  /** Optional Tailscale IPv4 discovery seam; defaults to scanning `os.networkInterfaces()` for `100.64.0.0/10`. */
  tailscaleAddress?(): string | undefined;
  /** Optional peer IP seam for tests; defaults to `serve.requestIP(request)?.address`. */
  peerAddress?(request: Request, serve: RequestIpReader): string | undefined;
  /** Optional stage logger for startup bind fallback events. */
  onStage?: Stage;
  now?(): number;
};

type SessionRecord = { id: string; csrfToken: string; expiresAt: number };
type MagicRecord = { code: string; nextPath: string; expiresAt: number };

export type PageAuth = {
  /** Exact hostnames `startGateway` binds at startup (`["127.0.0.1"]`, `["0.0.0.0"]`, or `["127.0.0.1", "<tailscale-ip>"]`). */
  listenHosts(): readonly string[];
  /** Effective bind locked at startup. */
  activeBind(): WebBindMode;
  /** Demotes `activeBind` to `"loopback"` and logs a stage event if binding the extra interface fails. */
  demoteToLoopback(reason: string): void;
  /** Resolves the peer IP of an incoming HTTP request from `serve.requestIP` (or test override). */
  resolvePeerIp(request: Request, serve: RequestIpReader): string | undefined;
  authRequired(): boolean;
  /** `/healthz` is open to local loopback peers and requires a valid session for remote peers. */
  canReadHealth(request: Request, peerIp: string | undefined): boolean;
  hostAllowed(host: string | null, port: number): boolean;
  originAllowed(origin: string | null, port: number): boolean;
  /** Handles `/login`, `/auth/login`, `/auth/logout` and `/auth/magic`; undefined for other routes. */
  handleAuthRoute(request: Request, url: URL, port: number, peerIp?: string): Promise<Response> | Response | undefined;
  /** Returns the per-session CSRF token (or `doorToken` in open loopback mode), or a login HTML Response when unauthenticated. */
  pageTokenOrLogin(request: Request, url: URL): string | Response;
  /** Verifies protected API / WebSocket access (cookie + matching session CSRF token, or local-peer CLI doorToken). */
  authorizeProtected(request: Request, url: URL, port: number, peerIp?: string): boolean;
  /** Mints a 10-minute single-use mobile URL when `publicUrl` is configured; undefined otherwise. */
  issueMagicUrl(nextPath?: string): string | undefined;
};

/** True only when the socket peer address itself is loopback (`127.0.0.1`, `::1`, `::ffff:127.0.0.1`). */
export function isLocalPeerAddress(address: string | null | undefined): boolean {
  if (address === undefined || address === null) return false;
  const normalized = address.trim().toLowerCase();
  return normalized === "127.0.0.1" || normalized === "::1" || normalized === "::ffff:127.0.0.1";
}

/** True for an IPv4 literal inside Tailscale's CGNAT block `100.64.0.0/10` (`100.64.0.0`..`100.127.255.255`). */
export function isTailscaleIpv4(ip: string): boolean {
  const parts = ip.trim().split(".");
  if (parts.length !== 4 || !parts.every((p) => /^\d{1,3}$/.test(p))) return false;
  const nums = parts.map(Number);
  if (nums.some((n) => n < 0 || n > 255)) return false;
  return nums[0] === 100 && nums[1]! >= 64 && nums[1]! <= 127;
}

/** Finds the Mac's active Tailscale IPv4 interface address, preferring `utun*` / `tailscale*` interfaces. */
export function detectTailscaleIpv4(): string | undefined {
  const interfaces = networkInterfaces();
  let fallback: string | undefined;
  for (const [name, addrs] of Object.entries(interfaces)) {
    if (addrs === undefined) continue;
    for (const info of addrs) {
      if (info.internal || info.family !== "IPv4" || !isTailscaleIpv4(info.address)) continue;
      if (/^(utun|tailscale)/i.test(name)) return info.address;
      fallback ??= info.address;
    }
  }
  return fallback;
}

/** Parses `host` or `host:port` (including bracketed IPv6 `[::1]:8787`); invalid ports return `NaN`. */
function splitHost(host: string): [string, number | undefined] {
  const trimmed = host.trim().toLowerCase();
  if (trimmed.startsWith("[")) {
    const close = trimmed.indexOf("]");
    if (close < 0) return [trimmed, Number.NaN];
    const name = trimmed.slice(0, close + 1);
    const rest = trimmed.slice(close + 1);
    if (rest === "") return [name, undefined];
    if (!rest.startsWith(":") || !/^\d+$/.test(rest.slice(1))) return [name, Number.NaN];
    return [name, Number(rest.slice(1))];
  }
  const colon = trimmed.lastIndexOf(":");
  if (colon < 0) return [trimmed, undefined];
  const portText = trimmed.slice(colon + 1);
  if (!/^\d+$/.test(portText)) return [trimmed.slice(0, colon), Number.NaN];
  return [trimmed.slice(0, colon), Number(portText)];
}

/** The web page is the default destination after sign-in. */
const DEFAULT_NEXT_PATH = "/webui/";

/** Allows only clean same-origin relative paths; rejects `//`, `\`, control chars and encoded tab/newline tricks. */
function safeNextPath(raw: string | null | undefined): string {
  if (raw === undefined || raw === null || raw === "") return DEFAULT_NEXT_PATH;
  if (!raw.startsWith("/") || raw.startsWith("//") || raw.includes("\\")) return DEFAULT_NEXT_PATH;
  if (/[\u0000-\u001f\u007f]/.test(raw) || /%(?:09|0a|0d|2f|5c)/i.test(raw)) return DEFAULT_NEXT_PATH;
  return raw;
}

function parseCookie(header: string | null, name: string): string | undefined {
  if (header === null || header === "") return undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

function constantTimeMatch(expected: string, candidate: string): boolean {
  const a = createHash("sha256").update(expected, "utf8").digest();
  const b = createHash("sha256").update(candidate, "utf8").digest();
  return timingSafeEqual(a, b);
}

const isCliDoorPath = (pathname: string): boolean =>
  pathname === "/input" || pathname.startsWith("/device/") || pathname === "/board/update";

export function createPageAuth(doorToken: string, config?: WebAuthConfig): PageAuth {
  const now = () => config?.now?.() ?? Date.now();
  const allowedHosts = () => config?.allowedHosts() ?? [];
  const publicUrl = () => config?.publicUrl().trim() ?? "";
  const password = () => {
    const value = config?.password();
    return value === undefined || value === "" ? undefined : value;
  };

  // Resolve and lock the effective listener bind once at server startup so the bound socket and the
  // login gate can never disagree across later runtime config edits.
  const requestedBind: WebBindMode = config?.bind() ?? "loopback";
  const initialPassword = password();
  let currentBind: WebBindMode = "loopback";
  let hostsToBind: readonly string[] = ["127.0.0.1"];

  if (requestedBind !== "loopback") {
    if (initialPassword === undefined) {
      config?.onStage?.("web_bind_fallback", {
        requested: requestedBind,
        actual: "loopback",
        reason: "missing_web_password",
      });
    } else if (requestedBind === "lan") {
      currentBind = "lan";
      hostsToBind = ["0.0.0.0"];
    } else {
      const tsAddress = (config?.tailscaleAddress ?? detectTailscaleIpv4)()?.trim();
      if (tsAddress === undefined || tsAddress === "" || isLocalPeerAddress(tsAddress)) {
        config?.onStage?.("web_bind_fallback", {
          requested: "tailscale",
          actual: "loopback",
          reason: "tailscale_address_not_found",
        });
      } else {
        currentBind = "tailscale";
        hostsToBind = ["127.0.0.1", tsAddress];
      }
    }
  }

  const sessions = new Map<string, SessionRecord>();
  const magicCodes = new Map<string, MagicRecord>();
  const failedByPeer = new Map<string, number[]>();

  const authRequired = (): boolean => currentBind !== "loopback" || password() !== undefined;

  const isLoopbackHost = (host: string | null, port: number): boolean => {
    if (host === null) return false;
    const [name, hostPort] = splitHost(host);
    return LOOPBACK_HOSTS.has(name) && (hostPort === undefined || hostPort === port);
  };

  const hostAllowed = (host: string | null, port: number): boolean => {
    if (isLoopbackHost(host, port)) return true;
    if (!authRequired() || host === null) return false;
    const raw = host.trim().toLowerCase();
    const [name, hostPort] = splitHost(raw);
    if (hostPort !== undefined && Number.isNaN(hostPort)) return false;
    return allowedHosts().some((entry) => {
      const normalized = entry.trim().toLowerCase();
      if (normalized.includes(":") && !normalized.startsWith("[")) return normalized === raw;
      const [allowedName, allowedPort] = splitHost(normalized);
      if (allowedPort !== undefined) return allowedName === name && allowedPort === (hostPort ?? port);
      return allowedName === name && (hostPort === undefined || hostPort === port);
    });
  };

  const originAllowed = (origin: string | null, port: number): boolean => {
    if (origin === null) return false;
    try {
      const parsed = new URL(origin);
      return hostAllowed(parsed.host, port);
    } catch {
      return false;
    }
  };

  const prune = (at: number) => {
    for (const [id, s] of sessions) if (s.expiresAt <= at) sessions.delete(id);
    for (const [code, m] of magicCodes) if (m.expiresAt <= at) magicCodes.delete(code);
    for (const [peer, times] of failedByPeer) {
      while (times.length > 0 && at - times[0]! >= RATE_WINDOW_MS) times.shift();
      if (times.length === 0) failedByPeer.delete(peer);
    }
  };

  const recordFailedAttempt = (peerKey: string, at: number) => {
    const existing = failedByPeer.get(peerKey);
    if (existing !== undefined) {
      existing.push(at);
      return;
    }
    if (failedByPeer.size >= MAX_FAILED_PEERS) {
      const oldestPeer = failedByPeer.keys().next().value;
      if (oldestPeer !== undefined) failedByPeer.delete(oldestPeer);
    }
    failedByPeer.set(peerKey, [at]);
  };

  const createSession = (request: Request, url: URL): { record: SessionRecord; cookie: string } => {
    const at = now();
    prune(at);
    if (sessions.size >= MAX_SESSIONS) {
      const oldest = sessions.keys().next().value;
      if (oldest !== undefined) sessions.delete(oldest);
    }
    const id = randomBytes(24).toString("base64url");
    const csrfToken = randomBytes(24).toString("base64url");
    const record: SessionRecord = { id, csrfToken, expiresAt: at + SESSION_TTL_MS };
    sessions.set(id, record);
    const secure = url.protocol === "https:" || request.headers.get("x-forwarded-proto") === "https" ? "; Secure" : "";
    const maxAge = Math.floor(SESSION_TTL_MS / 1000);
    const cookie = `${SESSION_COOKIE}=${id}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure}`;
    return { record, cookie };
  };

  const readSession = (request: Request): SessionRecord | undefined => {
    const at = now();
    prune(at);
    const sid = parseCookie(request.headers.get("cookie"), SESSION_COOKIE);
    if (sid === undefined) return undefined;
    return sessions.get(sid);
  };

  return {
    listenHosts: () => hostsToBind,
    activeBind: () => currentBind,
    demoteToLoopback(reason) {
      const previous = currentBind;
      currentBind = "loopback";
      hostsToBind = ["127.0.0.1"];
      config?.onStage?.("web_bind_fallback", { requested: previous, actual: "loopback", reason });
    },
    resolvePeerIp(request, serve) {
      return config?.peerAddress ? config.peerAddress(request, serve) : serve.requestIP(request)?.address;
    },
    authRequired,
    canReadHealth(request, peerIp) {
      if (isLocalPeerAddress(peerIp)) return true;
      return readSession(request) !== undefined;
    },
    hostAllowed,
    originAllowed,

    handleAuthRoute(request, url, port, peerIp) {
      if (request.method === "GET" && url.pathname === "/login") {
        const nextPath = safeNextPath(url.searchParams.get("next"));
        if (!authRequired() || readSession(request) !== undefined) {
          return new Response(null, { status: 303, headers: { location: nextPath } });
        }
        return new Response(loginHtml(nextPath, undefined, password() !== undefined), {
          headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
        });
      }

      if (request.method === "GET" && url.pathname === "/auth/magic") {
        const at = now();
        prune(at);
        const code = url.searchParams.get("code") ?? "";
        const magic = magicCodes.get(code);
        if (magic === undefined || magic.expiresAt <= at) {
          return new Response(loginHtml(DEFAULT_NEXT_PATH, "This sign-in link has expired or was already used.", password() !== undefined), {
            status: 403,
            headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
          });
        }
        magicCodes.delete(code);
        const { cookie } = createSession(request, url);
        const nextPath = safeNextPath(url.searchParams.get("next") ?? magic.nextPath);
        return new Response(null, {
          status: 303,
          headers: { location: nextPath, "set-cookie": cookie, "cache-control": "no-store" },
        });
      }

      if (request.method === "POST" && url.pathname === "/auth/login") {
        const origin = request.headers.get("origin");
        if (origin !== null && !originAllowed(origin, port)) {
          return new Response("origin not allowed", { status: 403 });
        }
        const peerKey = (peerIp?.trim().toLowerCase() || "unknown");
        return (async () => {
          const at = now();
          prune(at);
          const contentType = request.headers.get("content-type") ?? "";
          let submitted = "";
          let nextRaw: string | undefined;
          if (contentType.includes("application/json")) {
            try {
              const json = (await request.json()) as { password?: unknown; next?: unknown };
              if (typeof json.password === "string") submitted = json.password;
              if (typeof json.next === "string") nextRaw = json.next;
            } catch {
              // Malformed body treated as empty password below.
            }
          } else {
            const text = await request.text();
            const params = new URLSearchParams(text);
            submitted = params.get("password") ?? "";
            nextRaw = params.get("next") ?? undefined;
          }
          const nextPath = safeNextPath(nextRaw);
          const configured = password();
          if (configured === undefined) {
            return new Response(loginHtml(nextPath, "Web password is not configured on this host.", false), {
              status: 403,
              headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
            });
          }
          const peerFailures = failedByPeer.get(peerKey) ?? [];
          if (peerFailures.length >= MAX_FAILED_ATTEMPTS) {
            return new Response(loginHtml(nextPath, "Too many failed attempts from this device. Wait 10 minutes or use Telegram /web.", true), {
              status: 429,
              headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
            });
          }
          if (!constantTimeMatch(configured, submitted)) {
            recordFailedAttempt(peerKey, at);
            return new Response(loginHtml(nextPath, "Incorrect password.", true), {
              status: 401,
              headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
            });
          }
          failedByPeer.delete(peerKey);
          const { cookie } = createSession(request, url);
          return new Response(null, {
            status: 303,
            headers: { location: nextPath, "set-cookie": cookie, "cache-control": "no-store" },
          });
        })();
      }

      if (request.method === "POST" && url.pathname === "/auth/logout") {
        const session = readSession(request);
        if (session !== undefined && url.searchParams.get("token") !== session.csrfToken) {
          return new Response("token required", { status: 403 });
        }
        if (session !== undefined) sessions.delete(session.id);
        return new Response(null, {
          status: 303,
          headers: {
            location: "/login",
            "set-cookie": `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`,
            "cache-control": "no-store",
          },
        });
      }

      return undefined;
    },

    pageTokenOrLogin(request, url) {
      if (!authRequired()) return doorToken;
      const session = readSession(request);
      if (session !== undefined) return session.csrfToken;
      const nextPath = safeNextPath(`${url.pathname}${url.search}`);
      return new Response(loginHtml(nextPath, undefined, password() !== undefined), {
        status: 401,
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    },

    authorizeProtected(request, url, port, peerIp) {
      const givenToken = url.searchParams.get("token");
      const localPeer = isLocalPeerAddress(peerIp);
      if (!authRequired()) return localPeer && givenToken === doorToken;
      if (
        localPeer &&
        isCliDoorPath(url.pathname) &&
        isLoopbackHost(request.headers.get("host"), port) &&
        request.headers.get("origin") === null &&
        givenToken === doorToken
      ) {
        return true;
      }
      const session = readSession(request);
      return session !== undefined && givenToken === session.csrfToken;
    },

    issueMagicUrl(nextPath) {
      const base = publicUrl().replace(/\/+$/, "");
      if (base === "") return undefined;
      const at = now();
      prune(at);
      if (magicCodes.size >= MAX_MAGIC_CODES) {
        const oldest = magicCodes.keys().next().value;
        if (oldest !== undefined) magicCodes.delete(oldest);
      }
      const code = randomBytes(24).toString("base64url");
      const safeNext = safeNextPath(nextPath);
      magicCodes.set(code, { code, nextPath: safeNext, expiresAt: at + MAGIC_TTL_MS });
      return `${base}/auth/magic?code=${encodeURIComponent(code)}&next=${encodeURIComponent(safeNext)}`;
    },
  };
}
