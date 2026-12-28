// The tool catalog (k-chan-1): one registry of tools by registration. The base tools stay always
// offered (`homeagent-tools`); a channel's tools, the agent's features and the agent's MCP servers
// (k-brainmcp-1) are deferred, each in an extension of its own, and `tool_search` (pi-durable's)
// loads what the controller needs. Every turn's input names what is deferred and not loaded yet
// (`deferredLine`), read from the resolved agent, plus any enabled MCP server with no tools yet,
// so the host keeps no list of its own. It also lists the channels' cards (d-nolater-2), for
// `agent/home-card.ts`, so the card reads the channels from the one object that receives them.
//
// Caller: `run.ts` (`wiring/tasks.ts`, `wiring/start.ts`).

import type { Extension } from "@earendil-works/pi-durable";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import { channelToolsExtension, type ChannelCard, type ChannelTools } from "../channels/channel-tools";
import { deferredLine } from "./conversation-prompts";
import { createFeatureCatalog, type FeatureSandbox } from "./features";
import { createBrainMcp, type BrainMcpDeps } from "./mcp-brain";

export type ToolCatalog = {
  /** Installs the tools of every configured channel, deferred, in one extension. */
  installChannels(channels: readonly ChannelTools[]): void;
  /** The cards of the channels of the last `installChannels`, in that order; `[]` before the first call. */
  cards(): ChannelCard[];
  /**
   * The turn's line of deferred names: the features and MCP servers are re-read first (re-installed
   * when their set changed), so a feature or server written after start is listed and found without a
   * restart. Also names any enabled MCP server that currently has no tools in the catalog.
   */
  deferredLine(names: () => Promise<string[]>): Promise<string | undefined>;
  /** Stops all connected MCP servers at gateway shutdown. */
  close(): Promise<void>;
};

export function startToolCatalog(
  registry: { install(extension: Extension): void },
  featuresRoot: string,
  featuresSandbox: () => FeatureSandbox | undefined,
  mcp?: BrainMcpDeps,
  sharedKeys?: () => Record<string, string> | undefined,
): ToolCatalog {
  registry.install(createToolSearchExtension());
  const features = createFeatureCatalog(featuresRoot, featuresSandbox, (extension) => registry.install(extension), sharedKeys);
  features.refresh();
  const brainMcp = mcp === undefined ? undefined : createBrainMcp(mcp, (extension) => registry.install(extension));
  brainMcp?.refresh();
  let installed: readonly ChannelTools[] = [];
  return {
    installChannels: (channels) => {
      installed = channels;
      registry.install(channelToolsExtension(channels));
    },
    cards: () => installed.map((channel) => channel.card()),
    async deferredLine(names) {
      features.refresh();
      brainMcp?.refresh();
      const base = deferredLine(await names());
      const mcpStatus = brainMcp?.statusLine();
      if (base === undefined) return mcpStatus;
      if (mcpStatus === undefined) return base;
      return `${base}\n${mcpStatus}`;
    },
    async close() {
      await brainMcp?.close();
    },
  };
}
