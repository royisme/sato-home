// The sandbox's network refusals (s-net-1). A host the allowlist does not name is granted to the
// task that reached for it, with no card: domains are not an owner item. The two backends meet the
// refusal differently, and neither puts the host in the tool result. srt (pi) prints the host only in
// its own debug line on stderr; the Claude SDK asks `canUseTool` for "SandboxNetworkAccess" with the
// host in the input. Callers: executor/pi-session.ts, executor/pi.ts, claude/executor.ts.

import { isIP } from "node:net";

/** The SDK's name for a sandbox network request; the pi path reports its verdict row under it too. */
export const NETWORK_TOOL = "SandboxNetworkAccess";

/** The reason on the verdict row of a host the gateway granted on its own. */
export const NETWORK_REASON = "auto: network host";

// srt refuses to start on an allowlist entry it cannot read (a bare "intranet" is one), so only a
// dotted host name or an IPv4 literal is ever written into the settings. The last label of a name
// starts with a letter: a client may spell 127.0.0.1 as "127.1" or "0x7f.0.0.1", and srt prints the
// host as typed on an https request, so a name that ends in a number is no name.
const NAME = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z][a-z0-9-]*$/i;

/** True for a dotted host name or a public IPv4 literal: 127/8, 10/8, 172.16/12, 192.168/16 and 169.254/16 never. */
export const grantableHost = (host: string): boolean => {
  if (isIP(host) !== 4) return NAME.test(host);
  const [a = 0, b = 0] = host.split(".").map(Number);
  return !(a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254));
};

/** The line srt prints (debug mode) when the allowlist has no rule for a destination. */
const REFUSED = /No matching rule, denying: (\S+):\d+$/gm;

/** The hosts srt's stderr says the allowlist refused. */
export const blockedHostsOf = (stderr: string): string[] =>
  [...stderr.matchAll(REFUSED)].map((match) => match[1]!.toLowerCase());
