// The channel seam of the tool catalog (k-chan-1): a channel registers the tools of its own medium,
// and the host installs them all as one deferred extension, so the controller finds them through
// `tool_search` and a new channel needs no change to the controller, the persona or another channel.
// The channel's own code still decides safety (which chat, which files, which buttons the host owns)
// and delivery; the agent decides when and what. Each channel also supplies its host-card facts
// through `ChannelCard` (k-chan-2); the tool catalog lists the cards of the channels it was given, for
// `agent/home-card.ts` (d-nolater-2).
//
// Callers: `channels/telegram/telegram-tools.ts` (the first channel), `agent/tool-catalog.ts` (the install).

import { defineExtension, type Extension, type ToolRegistration } from "@earendil-works/pi-durable";

/** What one channel states about itself on the host card (k-chan-2). */
export type ChannelCard = { name: string; state: string; notes: string[] };

/** One channel: the tools of its medium (none on some) and its host-card facts. */
export type ChannelTools = {
  channel: string;
  tools(): ToolRegistration[];
  card(): ChannelCard;
};

/** The extension every channel's tools live in; never `homeagent-tools` (its rebuild mints a new session id). */
export const CHANNELS_EXTENSION = "homeagent-channels";

/** Every channel's tools as one extension, each one deferred: offered only once `tool_search` loads it. */
export function channelToolsExtension(channels: readonly ChannelTools[]): Extension {
  const tools = channels.flatMap((channel) => channel.tools()).map((tool): ToolRegistration => ({ ...tool, deferred: true }));
  return defineExtension({ name: CHANNELS_EXTENSION, tools });
}
