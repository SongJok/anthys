const DAY_MS = 24 * 60 * 60_000;
const DEFAULT_TZ = 'Asia/Shanghai';
const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;
const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

export interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: number;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour12: false,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      weekday: 'short',
    });
    formatterCache.set(timeZone, fmt);
  }
  return fmt;
}

/** 验证并解析系统默认时区（通过 DEFAULT_TIMEZONE 配置，缺省 Asia/Shanghai） */
export function resolveTimezone(
  env: Record<string, string | undefined> = process.env,
): string {
  const candidate = env['DEFAULT_TIMEZONE']?.trim();
  if (!candidate) return DEFAULT_TZ;
  try {
    getFormatter(candidate).format(0);
    return candidate;
  } catch {
    return DEFAULT_TZ;
  }
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

export function zonedParts(ms: number, timeZone = resolveTimezone()): ZonedParts {
  const parts = getFormatter(timeZone).formatToParts(ms);
  const map: Record<string, string> = {};
  for (const part of parts) {
    if (part.type !== 'literal') map[part.type] = part.value;
  }
  const rawHour = Number(map['hour'] ?? 0);
  return {
    year: Number(map['year'] ?? 1970),
    month: Number(map['month'] ?? 1),
    day: Number(map['day'] ?? 1),
    hour: rawHour === 24 ? 0 : rawHour,
    minute: Number(map['minute'] ?? 0),
    second: Number(map['second'] ?? 0),
    weekday: WEEKDAY_MAP[map['weekday'] ?? 'Sun'] ?? 0,
  };
}

export function zonedOffsetMs(ms: number, timeZone = resolveTimezone()): number {
  const parts = zonedParts(ms, timeZone);
  const utcEquivalent = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  // Align down to second precision because Date.UTC omits milliseconds
  const msTrunc = Math.floor(ms / 1000) * 1000;
  return utcEquivalent - msTrunc;
}

export function formatUtcOffsetLabel(offsetMs: number): string {
  const sign = offsetMs >= 0 ? '+' : '-';
  const absMinutes = Math.round(Math.abs(offsetMs) / 60_000);
  const hours = Math.floor(absMinutes / 60);
  const minutes = absMinutes % 60;
  return `UTC${sign}${pad(hours)}:${pad(minutes)}`;
}

export function startOfZonedDay(
  ms: number,
  timeZone = resolveTimezone(),
): number {
  const parts = zonedParts(ms, timeZone);
  const guess = Date.UTC(parts.year, parts.month - 1, parts.day, 0, 0, 0);
  const offset = zonedOffsetMs(guess, timeZone);
  const adjusted = guess - offset;
  // Re-verify across potential DST transitions
  const verify = zonedParts(adjusted, timeZone);
  if (verify.hour !== 0 || verify.minute !== 0) {
    return adjusted - (verify.hour * 60 + verify.minute) * 60_000;
  }
  return adjusted;
}

export function zonedWeekdayLabel(
  ms: number,
  timeZone = resolveTimezone(),
): string {
  return WEEKDAYS[zonedParts(ms, timeZone).weekday] ?? '周日';
}

export function formatZonedDate(
  ms: number,
  timeZone = resolveTimezone(),
): string {
  const parts = zonedParts(ms, timeZone);
  return `${parts.year}-${pad(parts.month)}-${pad(parts.day)}`;
}

export function formatZonedDateTime(
  ms: number,
  timeZone = resolveTimezone(),
): string {
  const parts = zonedParts(ms, timeZone);
  return `${formatZonedDate(ms, timeZone)} ${pad(parts.hour)}:${pad(parts.minute)}:${pad(parts.second)}`;
}

export function formatZonedMessageStamp(
  ms: number,
  timeZone = resolveTimezone(),
): string {
  const parts = zonedParts(ms, timeZone);
  return `${formatZonedDate(ms, timeZone)} ${pad(parts.hour)}:${pad(parts.minute)} ${zonedWeekdayLabel(ms, timeZone)}`;
}

export function formatZonedDayWithWeekday(
  ms: number,
  timeZone = resolveTimezone(),
): string {
  return `${formatZonedDate(ms, timeZone)}（${zonedWeekdayLabel(ms, timeZone)}）`;
}

export function zonedPromptClock(
  ms: number,
  timeZone = resolveTimezone(),
): string {
  const tomorrow = startOfZonedDay(ms, timeZone) + DAY_MS + 3_600_000;
  const offsetLabel = formatUtcOffsetLabel(zonedOffsetMs(ms, timeZone));
  return [
    `当前时间（${timeZone}，${offsetLabel}）：${formatZonedDateTime(ms, timeZone)}`,
    `今天是 ${formatZonedDayWithWeekday(ms, timeZone)}；明天是 ${formatZonedDayWithWeekday(tomorrow, timeZone)}；Unix 毫秒时间戳：${ms}`,
    '对话历史里的“今天/明天/昨天/本周/下周”等相对时间只在其消息标注的日期成立，不代表现在；涉及日期时一律以本段当前时间为准。',
  ].join('\n');
}
