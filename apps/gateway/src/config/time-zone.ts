// The host's own time zone (d-tz-1): the zone of the system it runs on, never a setting. The
// gateway captures it once at module load (`config.ts` for quiet hours), so a process keeps the
// zone it started with. A test may replace
// `Intl.DateTimeFormat.prototype.resolvedOptions` to fake the system's answer. `localIso` writes
// a log time in that zone (d-logtime-1) for `ops/log.ts` and `ops/prompt-record.ts`.

/**
 * The system's IANA time zone, e.g. `"Europe/Paris"`. `TZ` in the process environment wins, as
 * it does for `Intl` itself; `"UTC"` when the system reports no zone.
 */
export const systemTimeZone = (): string => {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return zone === "" ? "UTC" : zone;
};

/**
 * The instant as local wall time with milliseconds and that instant's offset, e.g.
 * `"2026-11-25T17:09:11.707-05:00"`; `+00:00` in UTC, never `Z`. The Date's local getters follow
 * the zone `systemTimeZone` reports, and the offset follows daylight time per instant.
 */
export const localIso = (date: Date): string => {
  const pad = (value: number, width = 2) => String(value).padStart(width, "0");
  const east = -date.getTimezoneOffset();
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
  const offset = `${east < 0 ? "-" : "+"}${pad(Math.floor(Math.abs(east) / 60))}:${pad(Math.abs(east) % 60)}`;
  return `${day}T${time}${offset}`;
};
