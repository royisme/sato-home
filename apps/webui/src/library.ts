// Types, boundary shape guards and pure formatting helpers for the Routines, Memory and Skills
// library pages (k-webui-7): schedule words matching Telegram `/routines`
// (`channels/telegram/telegram-routines.ts:77-112`), routine row summaries, memory display names,
// core file labels, byte sizes and relative ages. The page computes no dates: `date` and `time`
// are sliced straight from the route's `due` string.
//
// Callers: `api.ts` validates each library route response once using the guards here;
// `RoutinesPage.tsx`, `MemoryPage.tsx` and `SkillsPage.tsx` format rows and details. A test calls
// each function with fixed inputs.
import { formatRelativeAge } from "./rows";
import { type Locale, ourText, type TextKey } from "./text";

/** One routine as `GET /api/routines` returns it (k-libread-1): stored fields plus local `due` stamp. */
export type RoutineItem = {
  id: string;
  text: string;
  title?: string;
  dueAt: number;
  due: string;
  repeat: "once" | "daily" | "weekly";
  repeatTime?: string;
  repeatWeekday?: number;
  enabled: boolean;
  /** The space the routine is bound to, resolved live by the server (evo-c1); absent for a global routine. */
  space?: { id: number; conv: string; name: string };
  /** The agent's reason for the routine, verbatim (evo-c1); absent when none was given. */
  reason?: string;
  /** The routine's plan revision as the server holds it (evo-c1). */
  revision?: number;
};

/** `GET /api/routines`: the owner's configured time zone and pending routines soonest first. */
export type RoutinesList = { timeZone: string; routines: RoutineItem[] };

/** One core memory file or note entry from `GET /api/memory`. */
export type MemoryEntry = { path: string; bytes: number; changedAt: number };

/** `GET /api/memory`: core files in fixed order and notes newest first. */
export type MemoryList = { core: MemoryEntry[]; notes: MemoryEntry[] };

/** One memory file's contents and full size from `GET /api/memory/<path>`. */
export type MemoryFile = { path: string; text: string; truncated: boolean; changedAt: number; bytes: number };

/** One skill summary from `GET /api/skills`. */
export type SkillEntry = { slug: string; description?: string; bytes: number; changedAt: number };

/** One skill's full `SKILL.md` from `GET /api/skills/<slug>`, split into optional front matter and body. */
export type SkillDetail = {
  slug: string;
  description?: string;
  front: string | null;
  body: string;
  truncated: boolean;
  changedAt: number;
};

interface Fields {
  readonly [key: string]: unknown;
}

const isObject = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isString = (value: unknown): value is string => typeof value === "string";
const isBool = (value: unknown): value is boolean => typeof value === "boolean";
const isWeekday = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 6;

const isSpaceRef = (value: unknown): value is NonNullable<RoutineItem["space"]> =>
  isObject(value) && isNumber(value.id) && isString(value.conv) && isString(value.name);

const isRoutine = (value: unknown): value is RoutineItem => {
  if (!isObject(value)) return false;
  if (!isString(value.id) || !isString(value.text) || !isNumber(value.dueAt) || !isString(value.due)) return false;
  if (value.title !== undefined && !isString(value.title)) return false;
  if (!isBool(value.enabled)) return false;
  if (value.space !== undefined && !isSpaceRef(value.space)) return false;
  if (value.reason !== undefined && !isString(value.reason)) return false;
  if (value.revision !== undefined && !isNumber(value.revision)) return false;
  if (value.repeat === "once") {
    return (
      (value.repeatTime === undefined || isString(value.repeatTime)) &&
      (value.repeatWeekday === undefined || isWeekday(value.repeatWeekday))
    );
  }
  if (value.repeat === "daily") {
    return isString(value.repeatTime) && (value.repeatWeekday === undefined || isWeekday(value.repeatWeekday));
  }
  if (value.repeat === "weekly") {
    return isString(value.repeatTime) && isWeekday(value.repeatWeekday);
  }
  return false;
};

const isMemoryEntry = (value: unknown): value is MemoryEntry =>
  isObject(value) && isString(value.path) && isNumber(value.bytes) && isNumber(value.changedAt);

const isSkillEntry = (value: unknown): value is SkillEntry =>
  isObject(value) &&
  isString(value.slug) &&
  (value.description === undefined || isString(value.description)) &&
  isNumber(value.bytes) &&
  isNumber(value.changedAt);

/** Shape guard for `GET /api/routines`. */
export const isRoutinesList = (value: unknown): value is RoutinesList =>
  isObject(value) && isString(value.timeZone) && Array.isArray(value.routines) && value.routines.every(isRoutine);

/** Shape guard for `GET /api/memory`. */
export const isMemoryList = (value: unknown): value is MemoryList =>
  isObject(value) &&
  Array.isArray(value.core) &&
  value.core.every(isMemoryEntry) &&
  Array.isArray(value.notes) &&
  value.notes.every(isMemoryEntry);

/** Shape guard for `GET /api/memory/<path>`. */
export const isMemoryFile = (value: unknown): value is MemoryFile =>
  isObject(value) &&
  isString(value.path) &&
  isString(value.text) &&
  isBool(value.truncated) &&
  isNumber(value.changedAt) &&
  isNumber(value.bytes);

/** Shape guard for `GET /api/skills`. */
export const isSkillsList = (value: unknown): value is { skills: SkillEntry[] } =>
  isObject(value) && Array.isArray(value.skills) && value.skills.every(isSkillEntry);

/** Shape guard for `GET /api/skills/<slug>`. */
export const isSkillDetail = (value: unknown): value is SkillDetail =>
  isObject(value) &&
  isString(value.slug) &&
  (value.description === undefined || isString(value.description)) &&
  (value.front === null || isString(value.front)) &&
  isString(value.body) &&
  isBool(value.truncated) &&
  isNumber(value.changedAt);

/** Byte threshold at which sizes switch from bytes (`{n} B`) to kilobytes (`{n.n} KB`). */
const KB = 1024;

/** Weekday catalog keys indexed by `repeatWeekday` (Sunday = 0, as stored in `reach/routines.ts`). */
const WEEKDAY_KEYS: readonly TextKey[] = [
  "routines.weekday.0",
  "routines.weekday.1",
  "routines.weekday.2",
  "routines.weekday.3",
  "routines.weekday.4",
  "routines.weekday.5",
  "routines.weekday.6",
];

/** Fixed core memory file labels (`USER.md`, `MEMORY.md`, `OPEN.md`). */
const CORE_LABELS: Readonly<Record<string, TextKey>> = {
  "USER.md": "memory.core.user",
  "MEMORY.md": "memory.core.memory",
  "OPEN.md": "memory.core.open",
};

/** Splits the server's `localDateTime` stamp (`YYYY-MM-DD HH:MM...`) without computing dates. */
export function dueParts(due: string): { date: string; time: string } {
  return { date: due.slice(0, 10), time: due.slice(11, 16) };
}

/**
 * The routine's schedule in `locale`, using the exact words of Telegram `/routines`
 * (`channels/telegram/telegram-routines.ts:77-112`).
 */
export function formatSchedule(
  routine: Pick<RoutineItem, "repeat" | "repeatTime" | "repeatWeekday" | "due">,
  locale: Locale,
): string {
  if (routine.repeat === "daily") {
    return ourText(locale, "routines.daily", { time: routine.repeatTime ?? "" });
  }
  if (routine.repeat === "weekly") {
    const key = WEEKDAY_KEYS[routine.repeatWeekday ?? 0] ?? "routines.weekday.0";
    return ourText(locale, "routines.weekly", {
      weekday: ourText(locale, key),
      time: routine.repeatTime ?? "",
    });
  }
  const { date, time } = dueParts(routine.due);
  return ourText(locale, "routines.once", { date, time });
}

/** Line one of a routine list row: the agent's title when present, else its full text. */
export function routineRowTitle(routine: Pick<RoutineItem, "title" | "text">): string {
  return routine.title !== undefined && routine.title !== "" ? routine.title : routine.text;
}

/** Detail title of a routine: the agent's title, or our text "Routine" when absent (k-rtntitle-1). */
export function routineDetailTitle(routine: Pick<RoutineItem, "title">, locale: Locale): string {
  return routine.title !== undefined && routine.title !== "" ? routine.title : ourText(locale, "routines.untitled");
}

/**
 * Line two of a routine list row:
 * - off: `"off · <schedule>"` with no next date (an off row's `due` is stored `dueAt`, possibly past);
 * - on, `once`: `"<schedule>"` (the schedule already names the date and time);
 * - on, `daily` or `weekly`: `"<schedule> · next <date> <time>"`.
 */
export function routineRowLine(routine: RoutineItem, locale: Locale): string {
  const schedule = formatSchedule(routine, locale);
  if (!routine.enabled) return `${ourText(locale, "routines.off")} · ${schedule}`;
  if (routine.repeat === "once") return schedule;
  const { date, time } = dueParts(routine.due);
  return `${schedule} · ${ourText(locale, "routines.next", { date, time })}`;
}

/** The "When" row value of a routine detail: schedule plus `", your time ({timeZone})"`. */
export function routineWhenValue(routine: RoutineItem, timeZone: string, locale: Locale): string {
  return `${formatSchedule(routine, locale)}${ourText(locale, "routines.yourTime", { timeZone })}`;
}

/** File size: under 1,024 bytes `"{n} B"`, otherwise `"{n.n} KB"`. */
export function formatBytes(bytes: number): string {
  return bytes < KB ? `${bytes} B` : `${(bytes / KB).toFixed(1)} KB`;
}

/** Display name of a memory path: core files keep their name, notes drop `memory/` and `.md`. */
export function memoryDisplayName(path: string): string {
  if (!path.startsWith("memory/")) return path;
  const inner = path.slice("memory/".length);
  return inner.endsWith(".md") ? inner.slice(0, -3) : inner;
}

/** Line two of a core memory row: its fixed label (when known), size and relative age. */
export function coreMemoryLine(entry: MemoryEntry, now: number, locale: Locale): string {
  const size = formatBytes(entry.bytes);
  const age = formatRelativeAge(entry.changedAt, now, locale);
  const labelKey = CORE_LABELS[entry.path];
  return labelKey === undefined ? `${size} · ${age}` : `${ourText(locale, labelKey)} · ${size} · ${age}`;
}

/** Line two of a note row: size and relative age. */
export function noteMemoryLine(entry: MemoryEntry, now: number, locale: Locale): string {
  return `${formatBytes(entry.bytes)} · ${formatRelativeAge(entry.changedAt, now, locale)}`;
}

/** Subtitle of a memory detail view: full file size and `"changed {age}"`. */
export function memoryDetailMeta(file: { bytes: number; changedAt: number }, now: number, locale: Locale): string {
  const size = formatBytes(file.bytes);
  const age = formatRelativeAge(file.changedAt, now, locale);
  return `${size} · ${ourText(locale, "memory.changed", { age })}`;
}

/**
 * Runs one read and hands its answer or error to `on`, unless the returned cancel function ran first
 * (a route change overtook it). A page calls it from an effect and returns the cancel function.
 */
export function readLatest<T>(
  read: () => Promise<T>,
  on: { data: (value: T) => void; error: (caught: unknown) => void },
): () => void {
  let live = true;
  void read().then(
    (value) => {
      if (live) on.data(value);
    },
    (caught: unknown) => {
      if (live) on.error(caught);
    },
  );
  return () => {
    live = false;
  };
}

/** What `readSpaceRoutines` reads through: the page's fetch and token, as `api.ts` is built. */
export type SpaceRoutinesDeps = {
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  token: () => string;
};

/**
 * One space's routines from `GET /api/routines?conv=<conv>` (evo-c1): the same validation `api.ts`
 * applies to the unfiltered list, once at this boundary; a non-2xx answer rejects with the
 * server's one-line reason.
 */
export async function readSpaceRoutines(deps: SpaceRoutinesDeps, conv: string): Promise<RoutinesList> {
  const url = `/api/routines?conv=${encodeURIComponent(conv)}&token=${encodeURIComponent(deps.token())}`;
  const response = await deps.fetch(url);
  if (!response.ok) {
    const reason = (await response.text()).trim();
    throw new Error(reason === "" ? `${response.status} ${response.statusText}`.trim() : reason);
  }
  const body = await response.json();
  if (!isRoutinesList(body)) throw new Error("unexpected answer from /api/routines");
  return body;
}

/** "From {space}" in `locale` for a routine bound to a space; null when it belongs to none. */
export function routineSpaceText(routine: Pick<RoutineItem, "space">, locale: Locale): string | null {
  return routine.space === undefined ? null : ourText(locale, "routines.fromSpace", { name: routine.space.name });
}
