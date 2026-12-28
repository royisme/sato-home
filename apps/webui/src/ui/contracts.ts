// Shared internal contracts and pure helpers for homeAgent's own WebUI (k-webui-own):
// appearance, attachment descriptors, approval/block shapes, chat tag references, agent profiles,
// sidebar pins and bot instruction length limits. Zero third-party or external-app imports.
//
// Callers: `ui/`, `sidebar/`, `settings/`, `conversation/`, `rows.ts`, `files.ts`, `pins.ts`,
// `prefs.ts`, `botSave.ts`, `RoomCards.tsx`, `QuestionCard.tsx`.

export type AppAppearance = "system" | "light" | "dark";

export const isAppAppearance = (value: unknown): value is AppAppearance =>
  value === "system" || value === "light" || value === "dark";

/** Six-digit hex colour `#rrggbb` used for owner bubble accents. */
export type AvatarColor = `#${string}`;

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

export const isAvatarColor = (value: unknown): value is AvatarColor =>
  typeof value === "string" && HEX_COLOR.test(value);

export type AttachmentKind = "image" | "file";

export type AttachmentSummary = {
  id: string;
  name: string;
  size: number;
  kind: AttachmentKind;
  mimeType: string;
  previewKind: "none" | "image";
  previewUrl: string | null;
};

export type DraftAttachment = AttachmentSummary;

export type AgentApproval = {
  requestId: string;
  agentId: string;
  threadId: string;
  turnId: string;
  kind: "command";
  command: string;
  cwd: string | null;
  reason: string | null;
  grantRoot: string | null;
  permissions: string | null;
};

export type UiBlockStatus = "pending" | "answered" | "expired" | "closed";

export type AgentProfile = {
  id: string;
  name: string;
  title: string;
  description: string;
  notifications: boolean;
  provider: string;
  model: string;
  reasoningEffort: string;
  threadId: string | null;
  avatarSeed: string;
  avatarHue: number | null;
  avatarUrl: string | null;
  updatedAt: string | null;
  time: string;
  preview: string;
};

export type AgentMessage = {
  id: string;
  author: "you" | "agent";
  body: string;
  time: string;
  createdAt?: string;
  streaming?: boolean;
};

export type SidebarPinnedItem = {
  kind: "agent" | "channel";
  id: string;
};

export const sidebarPinnedItemKey = (item: SidebarPinnedItem): string => `${item.kind}:${item.id}`;

export type SidebarAgentState = { kind: "unread"; count: number };

export type FirstAgentDraft = {
  name: string;
  purpose: string;
  avatarSeed: string;
  avatarHue: number | null;
  suggestionId: string | null;
  provider: string;
  model: string;
};

export type FirstAgentSuggestion = {
  id: string;
  name: string;
  purpose: string;
};

/** Character caps enforced on bot instructions (matching gateway `BOT_CAP`). */
export const INPUT_LIMITS = {
  agentDescription: 3_000,
} as const;

export const instructionsTooLong = (value: string): boolean => value.length > INPUT_LIMITS.agentDescription;

const MIME_BY_EXT: ReadonlyMap<string, string> = new Map([
  ["png", "image/png"],
  ["jpg", "image/jpeg"],
  ["jpeg", "image/jpeg"],
  ["gif", "image/gif"],
  ["webp", "image/webp"],
  ["svg", "image/svg+xml"],
  ["avif", "image/avif"],
  ["bmp", "image/bmp"],
  ["ico", "image/x-icon"],
  ["pdf", "application/pdf"],
  ["txt", "text/plain"],
  ["md", "text/markdown"],
  ["json", "application/json"],
  ["csv", "text/csv"],
  ["html", "text/html"],
  ["css", "text/css"],
  ["js", "text/javascript"],
  ["ts", "text/typescript"],
  ["zip", "application/zip"],
  ["mp3", "audio/mpeg"],
  ["wav", "audio/wav"],
  ["mp4", "video/mp4"],
  ["webm", "video/webm"],
]);

/** Infers a MIME type from a filename extension, falling back to `application/octet-stream`. */
export function attachmentMimeTypeForName(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot < 0 || dot === name.length - 1) return "application/octet-stream";
  const ext = name.slice(dot + 1).toLowerCase();
  return MIME_BY_EXT.get(ext) ?? "application/octet-stream";
}

export type ChatTagKind = "agent" | "skill" | "mcp" | "quote" | "tab" | "thread";

export type ChatTagReference = {
  kind: ChatTagKind;
  id: string;
  name: string;
  start: number;
  end: number;
};

const CHAT_TAG_PATTERN = /@\[([^\]\r\n]+)\]\((agent|skill|mcp|quote|tab|thread)(\+uri)?:([^)\r\n]+)\)/gu;
const UNSAFE_QUOTE_NAME = /[[\]\\`<\r\n]/u;

function encodeChatTagComponent(value: string): string {
  return encodeURIComponent(value).replace(/\(/g, "%28").replace(/\)/g, "%29");
}

function decodeChatTagComponent(value: string, encoded: boolean): string {
  if (!encoded) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function toTagKind(value: string | undefined): ChatTagKind {
  if (value === "skill" || value === "mcp" || value === "quote" || value === "tab" || value === "thread") return value;
  return "agent";
}

/** Encodes a mention/reference token (`@[name](kind:id)`, falling back to `+uri` encoding when needed). */
export function serializeChatTagReference(kind: ChatTagKind, name: string, id: string): string {
  const unsafeName = kind === "quote" || kind === "tab" || kind === "thread" ? UNSAFE_QUOTE_NAME : /[\]\r\n]/u;
  if (name && id && !unsafeName.test(name) && !/[)\r\n]/u.test(id)) return `@[${name}](${kind}:${id})`;
  return `@[${encodeChatTagComponent(name)}](${kind}+uri:${encodeChatTagComponent(id)})`;
}

/** Extracts all structured `@[name](kind:id)` references from a draft string in order. */
export function chatTagReferences(value: string): ChatTagReference[] {
  return [...value.matchAll(CHAT_TAG_PATTERN)].map((match) => ({
    kind: toTagKind(match[2]),
    id: decodeChatTagComponent(match[4] ?? "", match[3] !== undefined),
    name: decodeChatTagComponent(match[1] ?? "", match[3] !== undefined),
    start: match.index ?? 0,
    end: (match.index ?? 0) + match[0].length,
  }));
}
