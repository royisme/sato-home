// The Wave 4 extensions at startup (k-wave4wire-1): the desktop helper, the browser preview, the relay and the Discord
// channel. Each is off by default; with every `enabled` false nothing starts (no subprocess, socket or timer) and no
// stage line is written. Each enabled one starts in its own try/catch (E3): a failure is one `extension_start_failed`
// line with a scrubbed message, and the gateway and the other extensions start anyway. Tokens come from the env only
// and never reach a stage line. Caller: `wiring/start.ts`, which registers `stop()` with the shutdown.
import { scrubSecrets } from "../agent/memory";
import { createBrowserToolHost, type BrowserToolHost } from "../agent/browser-tools";
import { BrowserSession } from "../browser/session";
import { createDiscordClient, type DiscordApprovalClick, type DiscordClient, type DiscordMessage } from "../channels/discord/client";
import type { AppConfig } from "../config/schema";
import type { EnvKey } from "../config/env-keys";
import { createHelperClient, type HelperClient } from "../desktop/helper-client";
import { createDesktopLease, type DesktopLease } from "../desktop/lease";
import { createOsPermissions } from "../desktop/policy";
import { connectRelayPeer, type RelayPeer } from "../relay/client";
import { startRelayServer, type RelayServer } from "../relay/server";

type Stage = (stage: string, fields?: Record<string, unknown>) => void;

export type ExtensionsDeps = {
  config: Pick<AppConfig, "desktop" | "browser" | "relay" | "discord">;
  env: Partial<Record<EnvKey, string>>;
  /** The agent home; the browser's isolated profiles live under it. */
  runDir: string;
  /** The owner's browser settings now, read when a browser tool runs (k-browsertools-1); default `config.browser`. */
  browserSettings?: () => AppConfig["browser"];
  /** Secret values every helper scrubs, and every failure message here. */
  envValues: () => readonly string[];
  onStage: Stage;
  /** Inbound Discord events; absent, each is one stage line without its text. */
  discord?: {
    onMessage?: (message: DiscordMessage) => void | Promise<void>;
    onApprovalButton?: (click: DiscordApprovalClick) => void | Promise<void>;
    /** How long the first Gateway connect may take before the start counts as failed (default 15 s). */
    connectTimeoutMs?: number;
  };
};

export type Extensions = {
  desktop?: HelperClient;
  desktopLease?: DesktopLease;
  browser?: BrowserSession;
  /** The browser tools' host (k-browsertools-1): it holds whichever session is open now, and `stop()` closes it. */
  browserHost: BrowserToolHost;
  relayServer?: RelayServer;
  relayPeer?: RelayPeer;
  discord?: DiscordClient;
  stop(): Promise<void>;
};

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Rejects after `ms`; the timer is cleared once `work` settles, so no timer outlives the start. */
async function within<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms); });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

export async function wireExtensions(deps: ExtensionsDeps): Promise<Extensions> {
  const { config, env, onStage } = deps;
  const handles: Omit<Extensions, "stop" | "browserHost"> = {};
  const failed = (name: string, error: unknown) =>
    onStage("extension_start_failed", { name, message: scrubSecrets(messageOf(error), deps.envValues()) });
  const skipped = (name: string, reason: string) => onStage("extension_skipped", { name, reason });

  if (config.desktop.enabled) {
    if (config.desktop.helperCommand.length === 0) skipped("desktop", "no helperCommand");
    else {
      try {
        const lease = createDesktopLease({ ownerPauseMs: config.desktop.ownerPauseMs });
        handles.desktop = createHelperClient({
          command: [...config.desktop.helperCommand], lease,
          permissions: createOsPermissions(config.desktop.osPermissionsGranted),
          allowedApps: new Set(config.desktop.allowedApps), envValues: deps.envValues(),
        });
        handles.desktopLease = lease;
        onStage("extension_started", { name: "desktop" });
      } catch (error) { failed("desktop", error); }
    }
  }

  if (config.browser.enabled) {
    if (config.browser.helperCommand.length === 0) skipped("browser", "no helperCommand");
    else {
      try {
        const started = await BrowserSession.start({
          runDir: deps.runDir, profileName: config.browser.profileName, helperCommand: config.browser.helperCommand,
          allowedOrigins: config.browser.allowedOrigins, secretValues: deps.envValues(),
        });
        if (!started.ok) throw new Error(started.reason);
        handles.browser = started.value;
        onStage("extension_started", { name: "browser" });
      } catch (error) { failed("browser", error); }
    }
  }

  if (config.relay.enabled && config.relay.mode !== "off") {
    const token = env.HOMEAGENT_RELAY_TOKEN ?? "";
    const roomId = config.relay.roomId.trim();
    const url = config.relay.url.trim();
    if (token === "") skipped("relay", "no HOMEAGENT_RELAY_TOKEN");
    else if (roomId === "") skipped("relay", "no roomId");
    else if (config.relay.mode === "client" && url === "") skipped("relay", "no url");
    else {
      try {
        if (config.relay.mode === "server") {
          handles.relayServer = startRelayServer({ host: config.relay.host, port: config.relay.port, tokens: { [roomId]: token } });
          onStage("extension_started", { name: "relay", mode: "server", port: handles.relayServer.port });
        } else {
          const peer = connectRelayPeer({ url, roomId, role: "host", token });
          peer.onError((error) => onStage("relay_frame_dropped", { message: scrubSecrets(error.message, deps.envValues()) }));
          handles.relayPeer = peer;
          onStage("extension_started", { name: "relay", mode: "client" });
        }
      } catch (error) { failed("relay", error); }
    }
  }

  if (config.discord.enabled) {
    const botToken = env.DISCORD_BOT_TOKEN ?? "";
    if (botToken === "") skipped("discord", "no DISCORD_BOT_TOKEN");
    else {
      let client: DiscordClient | undefined;
      try {
        const { allowedUsers, allowedGuilds, allowedChannels, allowDMs } = config.discord;
        client = createDiscordClient({
          gatewayUrl: config.discord.gatewayUrl, restBaseUrl: config.discord.restBaseUrl, botToken,
          allowlist: { allowedUsers, allowedGuilds, allowedChannels, allowDMs }, envValues: deps.envValues(),
          onMessage: deps.discord?.onMessage ?? ((message) => onStage("discord_message", { channelId: message.channelId })),
          onApprovalButton: deps.discord?.onApprovalButton ?? ((click) => onStage("discord_button", { requestId: click.requestId })),
          onStage,
        });
        await within(client.connect(), deps.discord?.connectTimeoutMs ?? 15_000, "discord connect");
        handles.discord = client;
        onStage("extension_started", { name: "discord" });
      } catch (error) {
        client?.close();
        failed("discord", error);
      }
    }
  }

  const stopOne = async (name: string, step: () => unknown) => {
    try {
      await step();
    } catch (error) {
      onStage("extension_stop_failed", { name, message: scrubSecrets(messageOf(error), deps.envValues()) });
    }
  };
  const browserHost = createBrowserToolHost({
    settings: deps.browserSettings ?? (() => config.browser), runDir: deps.runDir, envValues: deps.envValues,
    ...(handles.browser === undefined ? {} : { initial: handles.browser }),
  });
  return {
    ...handles,
    browserHost,
    async stop() {
      await stopOne("discord", () => handles.discord?.close());
      await stopOne("relay", () => handles.relayPeer?.close());
      await stopOne("relay", () => handles.relayServer?.stop());
      await stopOne("browser", () => browserHost.close());
      await stopOne("desktop", () => handles.desktop?.close());
    },
  };
}
