import { describe, expect, it } from 'vitest';
import {
  formatZonedDateTime,
  formatZonedMessageStamp,
  resolveTimezone,
  startOfZonedDay,
  zonedPromptClock,
} from './timezone.js';

describe('timezone', () => {
  it('默认使用 Asia/Shanghai，非法值回退默认值', () => {
    expect(resolveTimezone({})).toBe('Asia/Shanghai');
    expect(resolveTimezone({ DEFAULT_TIMEZONE: 'America/New_York' })).toBe(
      'America/New_York',
    );
    expect(resolveTimezone({ DEFAULT_TIMEZONE: 'Invalid/Timezone' })).toBe(
      'Asia/Shanghai',
    );
  });

  it('支持按指定时区格式化时间、计算日初与生成时钟提示', () => {
    const utcMidnight = Date.UTC(2026, 10, 30, 0, 30, 0);
    expect(formatZonedDateTime(utcMidnight, 'UTC')).toBe('2026-11-30 00:30:00');
    expect(formatZonedDateTime(utcMidnight, 'Asia/Shanghai')).toBe(
      '2026-11-30 08:30:00',
    );
    expect(formatZonedDateTime(utcMidnight, 'Asia/Tokyo')).toBe(
      '2026-11-30 09:30:00',
    );

    expect(startOfZonedDay(utcMidnight, 'UTC')).toBe(Date.UTC(2026, 10, 30, 0, 0, 0));
    expect(startOfZonedDay(utcMidnight, 'Asia/Shanghai')).toBe(
      Date.UTC(2026, 10, 29, 16, 0, 0),
    );

    expect(formatZonedMessageStamp(utcMidnight, 'Asia/Shanghai')).toBe(
      '2026-11-30 08:30 周一',
    );
    const clock = zonedPromptClock(utcMidnight, 'Asia/Tokyo');
    expect(clock).toContain('Asia/Tokyo');
    expect(clock).toContain('UTC+09:00');
    expect(clock).toContain('2026-11-30 09:30:00');
  });
});
