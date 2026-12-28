// Memory file names, size caps and the host's date stamp; no content policy.
import { BOT_CAP, botOfFile, THREAD_CAP, threadOfFile } from "./persona";

export const SNAPSHOT_FILES = ["SOUL.md", "IDENTITY.md", "USER.md", "OPEN.md", "MEMORY.md"] as const;
const PROPOSED_NAME = /^(?:USER\.md|OPEN\.md|MEMORY\.md|memory\/[a-z0-9-]{1,60}\.md)$/;
export const MEMORY_CAP = 4096;
export const USER_CAP = 3000;
export const OPEN_CAP = 2048;
export const TOPIC_CAP = 8000;
export const TODAY_TOKEN = "{{today}}";

export const stampToday = (files: Record<string, string>, day: string): Record<string, string> =>
  Object.fromEntries(Object.entries(files).map(([name, text]) => [name, text.split(TODAY_TOKEN).join(day)]));

export function capOf(name: string): number | undefined {
  if (name === "SOUL.md") return 3000;
  if (name === "IDENTITY.md") return 1000;
  if (name === "MEMORY.md") return MEMORY_CAP;
  if (name === "USER.md") return USER_CAP;
  if (name === "OPEN.md") return OPEN_CAP;
  // k-thread-1: a thread's own file, `threads/<name>.md`, its name checked by the one name rule (`threadName`).
  if (threadOfFile(name) !== undefined) return THREAD_CAP;
  // k-bot-1: a bot's own file, `bots/<name>.md`, its name checked by the bot name rule (`botName`).
  if (botOfFile(name) !== undefined) return BOT_CAP;
  if (!PROPOSED_NAME.test(name)) return undefined;
  return TOPIC_CAP;
}
