// Purpose: the Discord adapter chunks UTF-16 safely across code fences, fails closed on its allowlist,
// binds approval buttons to request, revision and digest (K9), and talks Gateway/REST v10 to a loopback fake.
import { afterEach, describe, expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { chunkDiscordMessage, DISCORD_MESSAGE_CAP } from "./chunk.ts";
import { createDiscordClient, DISCORD_INTENTS, type DiscordApprovalClick, type DiscordClient, type DiscordMessage } from "./client.ts";
import {
  buildApprovalComponents,
  decodeApprovalButton,
  encodeApprovalButton,
  isAllowedDiscordEvent,
  verifyApprovalButton,
  type DiscordAllowlist,
} from "./policy.ts";

const FENCE = "```";
const hasLoneSurrogate = (text: string) => {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    const high = code >= 0xd800 && code <= 0xdbff;
    const low = code >= 0xdc00 && code <= 0xdfff;
    const next = text.charCodeAt(i + 1);
    if (high && !(next >= 0xdc00 && next <= 0xdfff)) return true;
    if (low) return true;
    if (high) i++;
  }
  return false;
};
const fenceLines = (chunk: string) => chunk.split("\n").filter((line) => line.trimStart().startsWith(FENCE)).length;

describe("chunkDiscordMessage", () => {
  test("short text is one chunk and empty text is none", () => {
    expect(chunkDiscordMessage("hello")).toEqual(["hello"]);
    expect(chunkDiscordMessage("")).toEqual([]);
  });

  test("every chunk stays within 2000 code units", () => {
    const text = Array.from({ length: 900 }, (_, i) => "word" + i).join(" ");
    const chunks = chunkDiscordMessage(text);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(DISCORD_MESSAGE_CAP);
  });

  test("surrogate pairs are never split", () => {
    const text = "x" + "😀".repeat(3000);
    const chunks = chunkDiscordMessage(text);
    expect(chunks.length).toBeGreaterThan(2);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(DISCORD_MESSAGE_CAP);
      expect(hasLoneSurrogate(chunk)).toBe(false);
    }
    expect(chunks.join("")).toBe(text);
  });

  test("paragraph boundaries win over word boundaries", () => {
    const a = "a ".repeat(700).trim();
    const b = "b ".repeat(700).trim();
    expect(chunkDiscordMessage(a + "\n\n" + b)).toEqual([a, b]);
  });

  test("a fence cut in two is closed and reopened with its language within the limit", () => {
    const code = Array.from({ length: 400 }, (_, i) => "const value" + i + " = " + i + ";").join("\n");
    const text = "Intro line.\n" + FENCE + "ts\n" + code + "\n" + FENCE + "\nOutro.";
    const chunks = chunkDiscordMessage(text);
    expect(chunks.length).toBeGreaterThan(2);
    for (const [i, chunk] of chunks.entries()) {
      expect(chunk.length).toBeLessThanOrEqual(DISCORD_MESSAGE_CAP);
      expect(fenceLines(chunk) % 2).toBe(0);
      if (i > 0) expect(chunk.startsWith(FENCE + "ts\n")).toBe(true);
      if (i < chunks.length - 1) expect(chunk.endsWith("\n" + FENCE)).toBe(true);
    }
    expect(chunks.at(-1)?.endsWith("Outro.")).toBe(true);
    const lines = chunks.join("\n").split("\n").filter((line) => line.startsWith("const value"));
    expect(lines.length).toBe(400);
  });

  test("a small limit still holds with fences", () => {
    const text = FENCE + "python\n" + "print(1)\n".repeat(60) + FENCE;
    const chunks = chunkDiscordMessage(text, 64);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(64);
      expect(fenceLines(chunk) % 2).toBe(0);
    }
  });
});

const allow: DiscordAllowlist = { allowedUsers: ["100"], allowedGuilds: ["200"], allowedChannels: ["300"], allowDMs: true };

describe("isAllowedDiscordEvent", () => {
  test("an empty user list denies everyone", () => {
    const empty = { ...allow, allowedUsers: [] };
    expect(isAllowedDiscordEvent({ guildId: "200", channelId: "300", userId: "100", isBot: false }, empty)).toBe(false);
    expect(isAllowedDiscordEvent({ channelId: "9", userId: "100", isBot: false }, empty)).toBe(false);
  });

  test("bots are ignored even when listed", () => {
    expect(isAllowedDiscordEvent({ guildId: "200", channelId: "300", userId: "100", isBot: true }, allow)).toBe(false);
  });

  test("DMs follow allowDMs", () => {
    expect(isAllowedDiscordEvent({ channelId: "9", userId: "100", isBot: false }, allow)).toBe(true);
    expect(isAllowedDiscordEvent({ channelId: "9", userId: "100", isBot: false }, { ...allow, allowDMs: false })).toBe(false);
  });

  test("guild and channel must be listed; an empty channel list allows every channel", () => {
    const base = { userId: "100", isBot: false };
    expect(isAllowedDiscordEvent({ ...base, guildId: "200", channelId: "300" }, allow)).toBe(true);
    expect(isAllowedDiscordEvent({ ...base, guildId: "201", channelId: "300" }, allow)).toBe(false);
    expect(isAllowedDiscordEvent({ ...base, guildId: "200", channelId: "301" }, allow)).toBe(false);
    expect(isAllowedDiscordEvent({ ...base, guildId: "200", channelId: "301" }, { ...allow, allowedChannels: [] })).toBe(true);
    expect(isAllowedDiscordEvent({ ...base, userId: "101", guildId: "200", channelId: "300" }, allow)).toBe(false);
  });
});

const digest = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const binding = { requestId: "req_42", revision: 3, digest };

describe("approval button codec (K9)", () => {
  test("encode and decode round trip within 100 chars", () => {
    const id = encodeApprovalButton({ ...binding, decision: "allow" });
    expect(id).toBe("ha:v1:a:req_42:3:0123456789abcdef");
    const longest = encodeApprovalButton({ requestId: "r".repeat(64), revision: 9_999_999_999, digest, decision: "deny" });
    expect(longest.length).toBeLessThanOrEqual(100);
    expect(decodeApprovalButton(id)).toEqual({ decision: "allow", requestId: "req_42", revision: 3, digestPrefix: "0123456789abcdef" });
  });

  test("encode rejects what it cannot carry", () => {
    expect(() => encodeApprovalButton({ ...binding, requestId: "bad:id", decision: "allow" })).toThrow();
    expect(() => encodeApprovalButton({ ...binding, requestId: "r".repeat(65), decision: "allow" })).toThrow();
    expect(() => encodeApprovalButton({ ...binding, revision: -1, decision: "allow" })).toThrow();
    expect(() => encodeApprovalButton({ ...binding, digest: "short", decision: "allow" })).toThrow();
  });

  test("decode refuses malformed ids", () => {
    const bad: unknown[] = [
      "",
      "approve",
      "ha:v2:a:req:1:0123456789abcdef",
      "ha:v1:x:req:1:0123456789abcdef",
      "ha:v1:a:req:01:0123456789abcdef",
      "ha:v1:a:req:1:0123",
      "ha:v1:a:req:1:0123456789abcdef:extra",
      42,
    ];
    for (const id of bad) expect(decodeApprovalButton(id)).toBeUndefined();
  });

  test("verify needs the exact request, revision and digest", () => {
    const decoded = decodeApprovalButton(encodeApprovalButton({ ...binding, decision: "deny" }));
    if (!decoded) throw new Error("decode failed");
    expect(verifyApprovalButton(decoded, binding)).toBe(true);
    expect(verifyApprovalButton(decoded, { ...binding, revision: 4 })).toBe(false);
    expect(verifyApprovalButton(decoded, { ...binding, requestId: "req_43" })).toBe(false);
    expect(verifyApprovalButton(decoded, { ...binding, digest: "f" + digest.slice(1) })).toBe(false);
  });

  test("components carry an Allow and a Deny button", () => {
    const [row] = buildApprovalComponents(binding);
    expect(row?.type).toBe(1);
    expect(row?.components.map((b) => [b.type, b.style, b.label])).toEqual([
      [2, 3, "Allow"],
      [2, 4, "Deny"],
    ]);
    expect(decodeApprovalButton(row?.components[1]?.custom_id)?.decision).toBe("deny");
  });
});

// The loopback fake: a Gateway WebSocket at /gateway and REST under /api/v10, on 127.0.0.1 only.
type Post = { path: string; auth: string | null; body: Record<string, unknown> };
type Fake = {
  server: ReturnType<typeof Bun.serve>;
  posts: Post[];
  identify?: Record<string, unknown>;
  query: string;
  heartbeats: number;
  sock?: ServerWebSocket<undefined>;
  seq: number;
  dispatch(t: string, d: Record<string, unknown>): void;
};

const BOT_TOKEN = "loopback-fake-bot-credential";

function startFake(): Fake {
  const fake: Fake = {
    server: undefined as never,
    posts: [],
    query: "",
    heartbeats: 0,
    seq: 1,
    dispatch(t, d) {
      fake.seq += 1;
      fake.sock?.send(JSON.stringify({ op: 0, t, s: fake.seq, d }));
    },
  };
  fake.server = Bun.serve<undefined, never>({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req, server) {
      const url = new URL(req.url);
      if (url.pathname === "/gateway") {
        fake.query = url.search;
        return server.upgrade(req) ? undefined : new Response("upgrade failed", { status: 400 });
      }
      const body = (await req.json()) as Record<string, unknown>;
      fake.posts.push({ path: url.pathname, auth: req.headers.get("authorization"), body });
      if (url.pathname.startsWith("/api/v10/channels/")) return Response.json({ id: String(9000 + fake.posts.length) });
      return new Response(null, { status: 204 });
    },
    websocket: {
      open(ws) {
        fake.sock = ws;
        ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }));
      },
      message(ws, raw) {
        const payload = JSON.parse(String(raw)) as { op: number; d: Record<string, unknown> };
        if (payload.op === 2) {
          fake.identify = payload.d;
          ws.send(JSON.stringify({ op: 0, t: "READY", s: 1, d: { session_id: "sess-1", user: { id: "777" } } }));
        } else if (payload.op === 1) {
          fake.heartbeats += 1;
          ws.send(JSON.stringify({ op: 11 }));
        }
      },
    },
  });
  return fake;
}

async function waitFor(check: () => boolean, ms = 2000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await Bun.sleep(5);
  }
}

describe("Discord client against a loopback fake", () => {
  let fake: Fake | undefined;
  let client: DiscordClient | undefined;
  afterEach(() => {
    client?.close();
    fake?.server.stop(true);
    client = undefined;
    fake = undefined;
  });

  const setup = () => {
    const f = startFake();
    fake = f;
    const messages: DiscordMessage[] = [];
    const clicks: DiscordApprovalClick[] = [];
    const stages: string[] = [];
    const c = createDiscordClient({
      gatewayUrl: "ws://127.0.0.1:" + f.server.port + "/gateway",
      restBaseUrl: "http://127.0.0.1:" + f.server.port + "/api/v10",
      botToken: BOT_TOKEN,
      allowlist: allow,
      envValues: ["env-secret-value-abc123"],
      onMessage: (m) => void messages.push(m),
      onApprovalButton: (b) => void clicks.push(b),
      onStage: (stage, detail) => void stages.push(stage + " " + JSON.stringify(detail ?? {})),
    });
    client = c;
    return { f, c, messages, clicks, stages };
  };

  test("Hello leads to Identify and a heartbeat, then READY", async () => {
    const { f, c, stages } = setup();
    expect(await c.connect()).toEqual({ sessionId: "sess-1", botUserId: "777" });
    expect(f.query).toBe("?v=10&encoding=json");
    expect(f.identify?.token).toBe(BOT_TOKEN);
    expect(f.identify?.intents).toBe(DISCORD_INTENTS);
    await waitFor(() => f.heartbeats >= 1);
    expect(stages.join("\n")).not.toContain(BOT_TOKEN);
  });

  test("only allowed MESSAGE_CREATE events reach the handler", async () => {
    const { f, c, messages } = setup();
    await c.connect();
    const msg = (id: string, author: Record<string, unknown>, guild_id?: string) => ({
      id,
      channel_id: "300",
      guild_id,
      author,
      content: "text " + id,
    });
    f.dispatch("MESSAGE_CREATE", msg("1", { id: "666" }, "200"));
    f.dispatch("MESSAGE_CREATE", msg("2", { id: "100", bot: true }, "200"));
    f.dispatch("MESSAGE_CREATE", msg("3", { id: "100" }, "201"));
    f.dispatch("MESSAGE_CREATE", msg("4", { id: "100" }, "200"));
    await waitFor(() => messages.length >= 1);
    await Bun.sleep(20);
    expect(messages).toEqual([{ messageId: "4", channelId: "300", guildId: "200", userId: "100", text: "text 4" }]);
  });

  test("sendMessage posts fenced chunks within the cap, scrubbed, with components on the last", async () => {
    const { f, c, stages } = setup();
    await c.connect();
    const code = Array.from({ length: 300 }, (_, i) => "let item" + i + " = " + i + ";").join("\n");
    const text = "Key sk-abcdefghijklmnop1234 and env-secret-value-abc123 here.\n" + FENCE + "ts\n" + code + "\n" + FENCE; // secret-scan: allow
    const components = buildApprovalComponents(binding);
    const ids = await c.sendMessage("300", text, components);
    const posts = f.posts.filter((p) => p.path === "/api/v10/channels/300/messages");
    expect(posts.length).toBeGreaterThan(1);
    expect(ids.length).toBe(posts.length);
    for (const [i, post] of posts.entries()) {
      const content = String(post.body.content);
      expect(post.auth).toBe("Bot " + BOT_TOKEN);
      expect(content.length).toBeLessThanOrEqual(2000);
      expect(fenceLines(content) % 2).toBe(0);
      expect(content).not.toContain("sk-abcdefghijklmnop1234"); // secret-scan: allow
      expect(content).not.toContain("env-secret-value-abc123");
      expect(post.body.components === undefined).toBe(i < posts.length - 1);
    }
    expect(String(posts[0]?.body.content)).toContain("[secret]");
    expect(posts.at(-1)?.body.components).toEqual(components);
    expect(stages.join("\n")).not.toContain(BOT_TOKEN);
  });

  test("a valid button click is acknowledged and dispatched; malformed and unauthorized clicks are refused", async () => {
    const { f, c, clicks } = setup();
    await c.connect();
    const valid = encodeApprovalButton({ ...binding, decision: "allow" });
    const click = (id: string, userId: string, customId: string, type = 3) => ({
      id,
      token: "itoken-" + id,
      type,
      guild_id: "200",
      channel_id: "300",
      member: { user: { id: userId } },
      message: { id: "800" },
      data: { custom_id: customId, component_type: 2 },
    });
    f.dispatch("INTERACTION_CREATE", click("501", "100", "ha:v1:a:broken"));
    f.dispatch("INTERACTION_CREATE", click("502", "999", valid));
    f.dispatch("INTERACTION_CREATE", click("504", "100", valid, 2));
    f.dispatch("INTERACTION_CREATE", click("503", "100", valid));
    await waitFor(() => clicks.length >= 1 && f.posts.filter((p) => p.path.startsWith("/api/v10/interactions/")).length >= 2);
    await Bun.sleep(20);
    const callbacks = f.posts.filter((p) => p.path.startsWith("/api/v10/interactions/"));
    expect(callbacks.map((p) => p.path).sort()).toEqual([
      "/api/v10/interactions/501/itoken-501/callback",
      "/api/v10/interactions/503/itoken-503/callback",
    ]);
    const refused = callbacks.find((p) => p.path.includes("/501/"));
    expect(refused?.body.type).toBe(4);
    expect((refused?.body.data as Record<string, unknown>).flags).toBe(64);
    expect(callbacks.find((p) => p.path.includes("/503/"))?.body).toEqual({ type: 6 });
    expect(callbacks.every((p) => p.auth === null)).toBe(true);
    expect(clicks.length).toBe(1);
    const [got] = clicks;
    if (!got) throw new Error("no click");
    expect(got).toMatchObject({ decision: "allow", requestId: "req_42", revision: 3, userId: "100", interactionId: "503", messageId: "800" });
    expect(verifyApprovalButton(got, binding)).toBe(true);
    expect(verifyApprovalButton(got, { ...binding, revision: 2 })).toBe(false);
  });
});
