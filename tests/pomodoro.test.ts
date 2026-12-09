import { describe, expect, it } from 'vitest';
import {
  aggregateFocusByHour,
  clockToMinutes,
  computeWaterGoal,
  dndEndAt,
  dndPeriodCovers,
  emptyDailyStats,
  isDndActive,
} from '../src/shared/types/pomodoro';

describe('aggregateFocusByHour 专注时段分布', () => {
  it('跨天累加到 24 个槽位', () => {
    const a = emptyDailyStats('2026-11-26');
    a.focusByHour[9] = 25;
    a.focusByHour[14] = 50;
    const b = emptyDailyStats('2026-11-27');
    b.focusByHour[9] = 75;
    const out = aggregateFocusByHour([a, b]);
    expect(out.length).toBe(24);
    expect(out[9]).toBe(100);
    expect(out[14]).toBe(50);
    expect(out[8]).toBe(0);
  });

  it('容忍畸形数据（长度不对/非数字）', () => {
    const bad = { focusByHour: [1, 2, 3] as unknown as number[] }; // length 3, not 24
    const good = emptyDailyStats('2026-11-27');
    good.focusByHour[23] = 10;
    const out = aggregateFocusByHour([bad, good]);
    expect(out[23]).toBe(10);
    expect(out.reduce((s, n) => s + n, 0)).toBe(10);
  });

  it('空列表返回全零', () => {
    const out = aggregateFocusByHour([]);
    expect(out.every((v) => v === 0)).toBe(true);
  });
});

describe('勿扰时段', () => {
  const at = (hour: number, minute = 0) => new Date(2026, 11, 9, hour, minute, 0, 0);

  it('解析 HH:MM 并拒绝非法时间', () => {
    expect(clockToMinutes('12:30')).toBe(750);
    expect(clockToMinutes('00:00')).toBe(0);
    expect(clockToMinutes('24:00')).toBeNull();
    expect(clockToMinutes('9:00')).toBeNull();
  });

  it('普通时段包含开始、不含结束', () => {
    const period = { start: '12:00', end: '13:30' };
    expect(dndPeriodCovers(period, at(12, 0))).toBe(true);
    expect(dndPeriodCovers(period, at(13, 29))).toBe(true);
    expect(dndPeriodCovers(period, at(13, 30))).toBe(false);
    expect(dndPeriodCovers(period, at(11, 59))).toBe(false);
  });

  it('跨夜时段也能正确命中', () => {
    const period = { start: '22:00', end: '08:00' };
    expect(dndPeriodCovers(period, at(23, 0))).toBe(true);
    expect(dndPeriodCovers(period, at(7, 59))).toBe(true);
    expect(dndPeriodCovers(period, at(8, 0))).toBe(false);
    expect(dndPeriodCovers(period, at(12, 0))).toBe(false);
    expect(isDndActive([period], at(23, 0))).toBe(true);
  });

  it('给出当前时段的结束时间（跨夜顺延到次日）', () => {
    expect(dndEndAt([{ start: '12:00', end: '13:30' }], at(12, 10))).toBe(at(13, 30).getTime());
    expect(dndEndAt([{ start: '22:00', end: '08:00' }], at(23, 0))).toBe(
      new Date(2026, 11, 10, 8, 0, 0, 0).getTime(),
    );
    expect(dndEndAt([{ start: '12:00', end: '13:30' }], at(9, 0))).toBeNull();
  });

  it('多段时段取最近结束的一段', () => {
    const periods = [
      { start: '12:00', end: '13:30' },
      { start: '13:00', end: '14:00' },
    ];
    expect(dndEndAt(periods, at(13, 10))).toBe(at(13, 30).getTime());
  });
});

describe('computeWaterGoal 饮水目标', () => {
  it('默认身高体重给出合理目标', () => {
    const goal = computeWaterGoal(170, 65);
    expect(goal).toBeGreaterThanOrEqual(1200);
    expect(goal).toBeLessThanOrEqual(4000);
    expect(goal % 50).toBe(0);
  });

  it('越大体重目标越高', () => {
    expect(computeWaterGoal(170, 90)).toBeGreaterThan(computeWaterGoal(170, 55));
  });

  it('边界输入被钳制', () => {
    expect(computeWaterGoal(0, 0)).toBe(computeWaterGoal(100, 30));
  });
});
