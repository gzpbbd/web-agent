/**
 * Minimal 5-field cron support (minute hour day-of-month month day-of-week)
 * for scheduled tasks. Standard semantics: day-of-month and day-of-week are
 * OR-ed when both are restricted (neither is "*").
 */

export interface CronSchedule {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  domRestricted: boolean;
  dowRestricted: boolean;
}

function parseField(field: string, min: number, max: number, label: string): Set<number> {
  const values = new Set<number>();
  for (const part of field.split(",")) {
    const piece = part.trim();
    if (!piece) throw new Error(`cron 的${label}字段为空`);
    const [rangePart, stepPart] = piece.split("/");
    const step = stepPart === undefined ? 1 : Number(stepPart);
    if (!Number.isInteger(step) || step < 1) throw new Error(`cron 的${label}步长不合法：${piece}`);
    let start: number;
    let end: number;
    if (rangePart === "*") {
      start = min;
      end = max;
    } else if (rangePart!.includes("-")) {
      const [a, b] = rangePart!.split("-");
      start = Number(a);
      end = Number(b);
    } else {
      start = Number(rangePart);
      end = stepPart === undefined ? start : max;
    }
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < min || end > max || start > end) {
      throw new Error(`cron 的${label}取值不合法：${piece}（允许 ${min}-${max}）`);
    }
    for (let value = start; value <= end; value += step) values.add(value);
  }
  if (values.size === 0) throw new Error(`cron 的${label}字段没有取值`);
  return values;
}

export function parseCron(expression: string): CronSchedule {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error("cron 必须是 5 段：分 时 日 月 周（例如 0 9 * * 1-5）");
  }
  const [minute, hour, dom, month, dow] = fields as [string, string, string, string, string];
  const daysOfWeek = parseField(dow, 0, 7, "周");
  if (daysOfWeek.has(7)) {
    daysOfWeek.delete(7);
    daysOfWeek.add(0); // Sunday is both 0 and 7
  }
  return {
    minutes: parseField(minute, 0, 59, "分"),
    hours: parseField(hour, 0, 23, "时"),
    daysOfMonth: parseField(dom, 1, 31, "日"),
    months: parseField(month, 1, 12, "月"),
    daysOfWeek,
    domRestricted: dom.trim() !== "*",
    dowRestricted: dow.trim() !== "*",
  };
}

export function assertTimeZone(timeZone: string): void {
  new Intl.DateTimeFormat("en-US", { timeZone });
}

/** Offset (ms) of `timeZone` at `date`: local wall time minus UTC. */
function zoneOffsetMs(date: Date, timeZone: string): number {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const parts: Record<string, string> = {};
  for (const part of formatter.formatToParts(date)) parts[part.type] = part.value;
  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second),
  );
  return asUtc - date.getTime();
}

function matches(schedule: CronSchedule, local: Date): boolean {
  if (!schedule.months.has(local.getUTCMonth() + 1)) return false;
  if (!schedule.hours.has(local.getUTCHours())) return false;
  if (!schedule.minutes.has(local.getUTCMinutes())) return false;
  const dom = schedule.daysOfMonth.has(local.getUTCDate());
  const dow = schedule.daysOfWeek.has(local.getUTCDay());
  if (schedule.domRestricted && schedule.dowRestricted) return dom || dow;
  if (schedule.domRestricted) return dom;
  if (schedule.dowRestricted) return dow;
  return true;
}

/**
 * First instant strictly after `from` that matches the cron in `timeZone`.
 * Returns null when nothing matches within a year (e.g. 0 0 31 2 *).
 */
export function nextCronTime(
  expression: string,
  from: Date,
  timeZone: string,
  maxDays = 366,
): Date | null {
  const schedule = parseCron(expression);
  assertTimeZone(timeZone);
  const start = new Date(Math.floor(from.getTime() / 60_000) * 60_000 + 60_000); // next whole minute
  let offset = zoneOffsetMs(start, timeZone);
  let local = start.getTime() + offset;
  const limit = local + maxDays * 24 * 60 * 60_000;
  // 5 years of minutes at the ceiling; a year is the documented bound.
  while (local <= limit) {
    const localDate = new Date(local);
    if (matches(schedule, localDate)) {
      const candidate = new Date(local - offset);
      // DST guard: if the zone offset differs at the candidate, re-anchor and continue.
      const candidateOffset = zoneOffsetMs(candidate, timeZone);
      if (candidateOffset === offset) return candidate;
      offset = candidateOffset;
      local = candidate.getTime() + offset;
      continue;
    }
    local += 60_000;
  }
  return null;
}

/** Human-readable local time in the task's timezone (for tool output / UI). */
export function formatInZone(date: Date, timeZone: string): string {
  try {
    const formatter = new Intl.DateTimeFormat("zh-CN", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      weekday: "short",
    });
    return formatter.format(date);
  } catch {
    return date.toISOString();
  }
}