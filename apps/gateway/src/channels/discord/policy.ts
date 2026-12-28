// Who may reach the agent through Discord, and the approval buttons' custom_id codec. The allowlist
// fails closed: no listed user means nobody. A button binds the request id, its revision and a
// prefix of the action digest (K9); a typed message is never an approval.
import { timingSafeEqual } from "node:crypto";

export type DiscordAllowlist = {
  allowedUsers: readonly string[];
  allowedGuilds: readonly string[];
  /** Empty: every channel of an allowed guild. */
  allowedChannels: readonly string[];
  allowDMs: boolean;
};

export type DiscordEventSource = {
  /** Undefined for a direct message. */
  guildId?: string;
  channelId: string;
  userId: string;
  isBot: boolean;
};

/** True only for a listed human user, in a DM when DMs are on or in a listed guild and channel. */
export function isAllowedDiscordEvent(source: DiscordEventSource, allowlist: DiscordAllowlist): boolean {
  if (source.isBot) return false;
  if (allowlist.allowedUsers.length === 0 || !allowlist.allowedUsers.includes(source.userId)) return false;
  if (source.guildId === undefined) return allowlist.allowDMs === true;
  if (!allowlist.allowedGuilds.includes(source.guildId)) return false;
  return allowlist.allowedChannels.length === 0 || allowlist.allowedChannels.includes(source.channelId);
}

export type ApprovalDecision = "allow" | "deny";

export type ApprovalBinding = { requestId: string; revision: number; digest: string };

export type DecodedApprovalButton = {
  decision: ApprovalDecision;
  requestId: string;
  revision: number;
  digestPrefix: string;
};

/** Discord's custom_id cap. */
export const CUSTOM_ID_CAP = 100;
const PREFIX = "ha:v1";
const DIGEST_PREFIX_LENGTH = 16;
const REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/;
const DIGEST = /^[A-Za-z0-9_-]{16,}$/;
const CUSTOM_ID = /^ha:v1:([ad]):([A-Za-z0-9_-]{1,64}):(0|[1-9][0-9]{0,9}):([A-Za-z0-9_-]{16})$/;

const validRevision = (revision: number) => Number.isSafeInteger(revision) && revision >= 0 && revision <= 9_999_999_999;

/** The custom_id of one approval button; throws on an id, revision or digest it cannot carry. */
export function encodeApprovalButton(input: ApprovalBinding & { decision: ApprovalDecision }): string {
  if (input.decision !== "allow" && input.decision !== "deny") throw new Error("invalid decision");
  if (!REQUEST_ID.test(input.requestId)) throw new Error("invalid request id");
  if (!validRevision(input.revision)) throw new Error("invalid revision");
  if (!DIGEST.test(input.digest)) throw new Error("invalid digest");
  const code = input.decision === "allow" ? "a" : "d";
  const id = `${PREFIX}:${code}:${input.requestId}:${input.revision}:${input.digest.slice(0, DIGEST_PREFIX_LENGTH)}`;
  if (id.length > CUSTOM_ID_CAP) throw new Error("custom_id too long");
  return id;
}

/** The parsed custom_id, or undefined for anything not in the exact format. */
export function decodeApprovalButton(customId: unknown): DecodedApprovalButton | undefined {
  if (typeof customId !== "string" || customId.length > CUSTOM_ID_CAP) return undefined;
  const match = CUSTOM_ID.exec(customId);
  if (!match) return undefined;
  const revision = Number(match[3]);
  if (!validRevision(revision)) return undefined;
  return {
    decision: match[1] === "a" ? "allow" : "deny",
    requestId: match[2] ?? "",
    revision,
    digestPrefix: match[4] ?? "",
  };
}

/** True only when the button names this request and revision and its digest prefix matches. */
export function verifyApprovalButton(decoded: DecodedApprovalButton, expected: ApprovalBinding): boolean {
  if (!DIGEST.test(expected.digest)) return false;
  const encoder = new TextEncoder();
  const got = encoder.encode(decoded.digestPrefix);
  const want = encoder.encode(expected.digest.slice(0, DIGEST_PREFIX_LENGTH));
  const digestOk = got.length === want.length && timingSafeEqual(got, want);
  return digestOk && decoded.requestId === expected.requestId && decoded.revision === expected.revision;
}

export type DiscordButton = { type: 2; style: 3 | 4; label: string; custom_id: string };
export type DiscordActionRow = { type: 1; components: DiscordButton[] };

/** One action row with an Allow (green) and a Deny (red) button bound to this request. */
export function buildApprovalComponents(binding: ApprovalBinding): DiscordActionRow[] {
  return [
    {
      type: 1,
      components: [
        { type: 2, style: 3, label: "Allow", custom_id: encodeApprovalButton({ ...binding, decision: "allow" }) },
        { type: 2, style: 4, label: "Deny", custom_id: encodeApprovalButton({ ...binding, decision: "deny" }) },
      ],
    },
  ];
}
