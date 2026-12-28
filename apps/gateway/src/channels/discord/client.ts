// A Discord Gateway v10 and REST v10 client on Bun's own WebSocket and fetch. It identifies, keeps
// the heartbeat, passes allowed messages and approval button clicks on, and sends replies in
// Discord-sized chunks scrubbed of secrets (K12). The bot token goes only into the Identify payload
// and the REST Authorization header, never into a stage detail or an error.
import { scrubSecrets } from "../../agent/memory.ts";
import { chunkDiscordMessage } from "./chunk.ts";
import {
  decodeApprovalButton,
  isAllowedDiscordEvent,
  type DecodedApprovalButton,
  type DiscordActionRow,
  type DiscordAllowlist,
} from "./policy.ts";

/** GUILDS | GUILD_MESSAGES | DIRECT_MESSAGES | MESSAGE_CONTENT. */
export const DISCORD_INTENTS = (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15);

const OP = { dispatch: 0, heartbeat: 1, identify: 2, reconnect: 7, invalidSession: 9, hello: 10, heartbeatAck: 11 };
/** Interaction callback types: an ephemeral reply, and a silent acknowledgement of a button. */
const CALLBACK = { reply: 4, deferredUpdate: 6 };
const EPHEMERAL = 64;
const SNOWFLAKE = /^[0-9]{1,25}$/;
const INTERACTION_TOKEN = /^[A-Za-z0-9._-]{1,500}$/;

export type DiscordMessage = {
  messageId: string;
  channelId: string;
  guildId?: string;
  userId: string;
  text: string;
};

export type DiscordApprovalClick = DecodedApprovalButton & {
  interactionId: string;
  channelId: string;
  guildId?: string;
  userId: string;
  messageId?: string;
};

export type DiscordClientOptions = {
  /** For example `wss://gateway.discord.gg`; the client adds `?v=10&encoding=json`. */
  gatewayUrl: string;
  /** For example `https://discord.com/api/v10`. */
  restBaseUrl: string;
  botToken: string;
  allowlist: DiscordAllowlist;
  /** Secret values to scrub; the default is the configured keys (memory.ts). */
  envValues?: readonly string[];
  onMessage: (message: DiscordMessage) => void | Promise<void>;
  /** The caller checks the click against its pending request with `verifyApprovalButton`. */
  onApprovalButton: (click: DiscordApprovalClick) => void | Promise<void>;
  onStage?: (stage: string, detail?: Record<string, unknown>) => void;
};

export type DiscordClient = {
  /** Opens the Gateway connection; resolves on READY, rejects if it closes first. */
  connect(): Promise<{ sessionId: string; botUserId: string }>;
  /** Sends `text` in chunks; `components` go on the last one. Resolves the message ids. */
  sendMessage(channelId: string, text: string, components?: DiscordActionRow[]): Promise<string[]>;
  close(): void;
};

type GatewayPayload = { op?: unknown; d?: unknown; s?: unknown; t?: unknown };
type Json = Record<string, unknown>;

const asObject = (value: unknown): Json | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Json) : undefined;
const asString = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function createDiscordClient(options: DiscordClientOptions): DiscordClient {
  const stage = (name: string, detail?: Record<string, unknown>) => options.onStage?.(name, detail);
  let ws: WebSocket | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let seq: number | null = null;
  let closed = false;

  const send = (payload: Json) => {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
  };
  const beat = () => send({ op: OP.heartbeat, d: seq });
  const stopHeartbeat = () => {
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = undefined;
  };

  const post = async (path: string, body: Json, auth: boolean): Promise<Json | undefined> => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (auth) headers.authorization = `Bot ${options.botToken}`;
    const res = await fetch(`${options.restBaseUrl}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
    if (!res.ok) throw new Error(`discord rest ${path.split("/")[1] ?? ""} failed: ${res.status}`);
    const text = await res.text();
    return text ? asObject(JSON.parse(text)) : undefined;
  };

  const callback = async (interactionId: string, token: string, body: Json) => {
    if (!SNOWFLAKE.test(interactionId) || !INTERACTION_TOKEN.test(token)) return;
    try {
      await post(`/interactions/${interactionId}/${token}/callback`, body, false);
    } catch (error) {
      stage("discord_callback_failed", { error: message(error) });
    }
  };

  const onMessageCreate = async (d: Json) => {
    const author = asObject(d.author);
    const userId = asString(author?.id);
    const channelId = asString(d.channel_id);
    const messageId = asString(d.id);
    if (!userId || !channelId || !messageId) return;
    const guildId = asString(d.guild_id);
    if (!isAllowedDiscordEvent({ guildId, channelId, userId, isBot: author?.bot === true }, options.allowlist)) {
      stage("discord_message_refused", { channelId, guildId });
      return;
    }
    await options.onMessage({ messageId, channelId, guildId, userId, text: asString(d.content) ?? "" });
  };

  const onInteractionCreate = async (d: Json) => {
    if (d.type !== 3) return; // only message component (button) clicks
    const interactionId = asString(d.id);
    const token = asString(d.token);
    const channelId = asString(d.channel_id);
    const user = asObject(asObject(d.member)?.user) ?? asObject(d.user);
    const userId = asString(user?.id);
    if (!interactionId || !token || !channelId || !userId) return;
    const guildId = asString(d.guild_id);
    if (!isAllowedDiscordEvent({ guildId, channelId, userId, isBot: user?.bot === true }, options.allowlist)) {
      stage("discord_button_refused", { reason: "not allowed", channelId, guildId });
      return;
    }
    const decoded = decodeApprovalButton(asObject(d.data)?.custom_id);
    if (!decoded) {
      stage("discord_button_refused", { reason: "malformed", channelId, guildId });
      await callback(interactionId, token, {
        type: CALLBACK.reply,
        data: { content: "This button is not valid.", flags: EPHEMERAL },
      });
      return;
    }
    // Acknowledge first: Discord fails the click if no callback arrives within three seconds.
    await callback(interactionId, token, { type: CALLBACK.deferredUpdate });
    const messageId = asString(asObject(d.message)?.id);
    await options.onApprovalButton({ ...decoded, interactionId, channelId, guildId, userId, messageId });
  };

  const run = (work: Promise<void>, event: string) =>
    work.catch((error) => stage("discord_handler_failed", { event, error: message(error) }));

  const onHello = (d: Json | undefined) => {
    const interval = typeof d?.heartbeat_interval === "number" ? d.heartbeat_interval : 41_250;
    stopHeartbeat();
    heartbeat = setInterval(beat, interval);
    send({
      op: OP.identify,
      d: {
        token: options.botToken,
        intents: DISCORD_INTENTS,
        properties: { os: "darwin", browser: "homeagent", device: "homeagent" },
      },
    });
    beat();
  };

  const connect = () =>
    new Promise<{ sessionId: string; botUserId: string }>((resolve, reject) => {
      if (closed) return reject(new Error("discord client closed"));
      let ready = false;
      const socket = new WebSocket(`${options.gatewayUrl}?v=10&encoding=json`);
      ws = socket;
      socket.onmessage = (event) => {
        let payload: GatewayPayload;
        try {
          payload = JSON.parse(String(event.data)) as GatewayPayload;
        } catch {
          return;
        }
        if (typeof payload.s === "number") seq = payload.s;
        const d = asObject(payload.d);
        if (payload.op === OP.hello) return onHello(d);
        if (payload.op === OP.heartbeat) return beat();
        if (payload.op === OP.reconnect || payload.op === OP.invalidSession) {
          stage("discord_session_ended", { op: payload.op });
          return;
        }
        if (payload.op !== OP.dispatch || !d) return;
        if (payload.t === "READY") {
          ready = true;
          const botUserId = asString(asObject(d.user)?.id) ?? "";
          stage("discord_ready", { botUserId });
          resolve({ sessionId: asString(d.session_id) ?? "", botUserId });
        } else if (payload.t === "MESSAGE_CREATE") {
          void run(onMessageCreate(d), "MESSAGE_CREATE");
        } else if (payload.t === "INTERACTION_CREATE") {
          void run(onInteractionCreate(d), "INTERACTION_CREATE");
        }
      };
      socket.onclose = (event) => {
        stopHeartbeat();
        stage("discord_closed", { code: event.code });
        if (!ready) reject(new Error(`discord gateway closed before READY: ${event.code}`));
      };
    });

  const sendMessage = async (channelId: string, text: string, components?: DiscordActionRow[]) => {
    if (!SNOWFLAKE.test(channelId)) throw new Error("invalid channel id");
    const chunks = chunkDiscordMessage(scrubSecrets(text, options.envValues));
    if (chunks.length === 0 && components) chunks.push(""); // a components-only message
    const ids: string[] = [];
    for (const [i, content] of chunks.entries()) {
      const body: Json = { content, allowed_mentions: { parse: [] } };
      if (components && i === chunks.length - 1) body.components = components;
      const id = asString((await post(`/channels/${channelId}/messages`, body, true))?.id);
      if (id) ids.push(id);
    }
    return ids;
  };

  const close = () => {
    closed = true;
    stopHeartbeat();
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) ws.close(1000);
  };

  return { connect, sendMessage, close };
}
