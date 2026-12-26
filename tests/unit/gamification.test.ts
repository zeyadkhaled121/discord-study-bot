import { describe, expect, it } from 'vitest';
import {
  addCalendarDays,
  computeLocalDate,
  computeLocalHour,
  computePhase2Xp,
  computeWallClockDate,
  diffCalendarDays,
  getLevelProgress,
  levelFromXp,
  xpForLevel,
} from '../../src/config/constants.js';

describe('Phase 2 gamification math & calendar helpers', () => {
  describe('computePhase2Xp', () => {
    it.each([
      {
        label: '0 + 25m (100% tier)',
        input: { durationMinutes: 25, priorLocalDayMinutes: 0, isFullCycle: false, isCoworking: false },
        expected: { xpEarned: 25, baseXp: 25, cycleBonus: 0, coworkingBonus: 0, hitRestSoftCap: false },
      },
      {
        label: '350 + 30m (10m @ 100% + 20m @ 50%)',
        input: { durationMinutes: 30, priorLocalDayMinutes: 350, isFullCycle: false, isCoworking: false },
        expected: { xpEarned: 20, baseXp: 20, cycleBonus: 0, coworkingBonus: 0, hitRestSoftCap: false },
      },
      {
        label: '360 + 25m (25m @ 50%, Math.round(12.5) = 13)',
        input: { durationMinutes: 25, priorLocalDayMinutes: 360, isFullCycle: false, isCoworking: false },
        expected: { xpEarned: 13, baseXp: 13, cycleBonus: 0, coworkingBonus: 0, hitRestSoftCap: false },
      },
      {
        label: '590 + 25m (10m @ 50% + 15m @ 0%, triggers rest soft cap)',
        input: { durationMinutes: 25, priorLocalDayMinutes: 590, isFullCycle: false, isCoworking: false },
        expected: { xpEarned: 5, baseXp: 5, cycleBonus: 0, coworkingBonus: 0, hitRestSoftCap: true },
      },
      {
        label: '600 + 25m (wholly in 0% tier, triggers rest soft cap)',
        input: { durationMinutes: 25, priorLocalDayMinutes: 600, isFullCycle: false, isCoworking: false },
        expected: { xpEarned: 0, baseXp: 0, cycleBonus: 0, coworkingBonus: 0, hitRestSoftCap: true },
      },
      {
        label: '575 + 25m = 600 exact boundary (does not exceed 600)',
        input: { durationMinutes: 25, priorLocalDayMinutes: 575, isFullCycle: false, isCoworking: false },
        expected: { xpEarned: 13, baseXp: 13, cycleBonus: 0, coworkingBonus: 0, hitRestSoftCap: false },
      },
    ])('computes soft-cap boundary: $label', ({ input, expected }) => {
      expect(computePhase2Xp(input)).toEqual(expected);
    });

    it('awards 0 XP for <10m sessions, xpPerMinute <= 0, and recovered_stale/cancelled', () => {
      expect(
        computePhase2Xp({
          durationMinutes: 9,
          priorLocalDayMinutes: 0,
          isFullCycle: true,
          isCoworking: true,
        }),
      ).toEqual({
        xpEarned: 0,
        baseXp: 0,
        cycleBonus: 0,
        coworkingBonus: 0,
        hitRestSoftCap: false,
      });

      expect(
        computePhase2Xp({
          durationMinutes: 25,
          priorLocalDayMinutes: 0,
          isFullCycle: true,
          isCoworking: true,
          xpPerMinute: 0,
        }),
      ).toEqual({
        xpEarned: 0,
        baseXp: 0,
        cycleBonus: 0,
        coworkingBonus: 0,
        hitRestSoftCap: false,
      });

      expect(
        computePhase2Xp({
          durationMinutes: 25,
          priorLocalDayMinutes: 0,
          isFullCycle: true,
          isCoworking: true,
          xpPerMinute: -2,
        }),
      ).toEqual({
        xpEarned: 0,
        baseXp: 0,
        cycleBonus: 0,
        coworkingBonus: 0,
        hitRestSoftCap: false,
      });

      expect(
        computePhase2Xp({
          durationMinutes: 30,
          priorLocalDayMinutes: 0,
          isFullCycle: false,
          isCoworking: true,
          status: 'recovered_stale',
        }),
      ).toEqual({
        xpEarned: 0,
        baseXp: 0,
        cycleBonus: 0,
        coworkingBonus: 0,
        hitRestSoftCap: false,
      });

      expect(
        computePhase2Xp({
          durationMinutes: 30,
          priorLocalDayMinutes: 600,
          isFullCycle: false,
          isCoworking: false,
          status: 'recovered_stale',
        }),
      ).toEqual({
        xpEarned: 0,
        baseXp: 0,
        cycleBonus: 0,
        coworkingBonus: 0,
        hitRestSoftCap: false,
      });
    });

    it('applies +15 cycle and +10 coworking bonuses for >=20m and suppresses at >=600m prior', () => {
      // <20m gets base XP only (no bonuses)
      expect(
        computePhase2Xp({
          durationMinutes: 19,
          priorLocalDayMinutes: 0,
          isFullCycle: true,
          isCoworking: true,
        }),
      ).toEqual({
        xpEarned: 19,
        baseXp: 19,
        cycleBonus: 0,
        coworkingBonus: 0,
        hitRestSoftCap: false,
      });

      // Exactly 20m gets both bonuses (+15 +10)
      expect(
        computePhase2Xp({
          durationMinutes: 20,
          priorLocalDayMinutes: 0,
          isFullCycle: true,
          isCoworking: true,
        }),
      ).toEqual({
        xpEarned: 45,
        baseXp: 20,
        cycleBonus: 15,
        coworkingBonus: 10,
        hitRestSoftCap: false,
      });

      // Custom xpPerMinute multiplies base XP but keeps fixed bonuses
      expect(
        computePhase2Xp({
          durationMinutes: 25,
          priorLocalDayMinutes: 0,
          isFullCycle: true,
          isCoworking: true,
          xpPerMinute: 2,
        }),
      ).toEqual({
        xpEarned: 75,
        baseXp: 50,
        cycleBonus: 15,
        coworkingBonus: 10,
        hitRestSoftCap: false,
      });

      // Crossing 600m from below (590 + 25) still awards bonuses
      expect(
        computePhase2Xp({
          durationMinutes: 25,
          priorLocalDayMinutes: 590,
          isFullCycle: true,
          isCoworking: true,
        }),
      ).toEqual({
        xpEarned: 30,
        baseXp: 5,
        cycleBonus: 15,
        coworkingBonus: 10,
        hitRestSoftCap: true,
      });

      // Starting at >=600m suppresses all base XP and bonuses
      expect(
        computePhase2Xp({
          durationMinutes: 25,
          priorLocalDayMinutes: 600,
          isFullCycle: true,
          isCoworking: true,
        }),
      ).toEqual({
        xpEarned: 0,
        baseXp: 0,
        cycleBonus: 0,
        coworkingBonus: 0,
        hitRestSoftCap: true,
      });
    });
  });

  describe('xpForLevel, levelFromXp, and getLevelProgress', () => {
    it('evaluates quadratic level thresholds 25L^2 + 75L', () => {
      expect(xpForLevel(-5)).toBe(0);
      expect(xpForLevel(0)).toBe(0);
      expect(xpForLevel(1)).toBe(100);
      expect(xpForLevel(2)).toBe(250);
      expect(xpForLevel(5)).toBe(1000);
      expect(xpForLevel(10)).toBe(3250);
    });

    it.each([
      {
        xp: 0,
        expected: {
          level: 1,
          currentLevelFloorXp: 0,
          nextLevelXp: 100,
          xpIntoLevel: 0,
          xpRequiredForNext: 100,
        },
      },
      {
        xp: 99,
        expected: {
          level: 1,
          currentLevelFloorXp: 0,
          nextLevelXp: 100,
          xpIntoLevel: 99,
          xpRequiredForNext: 100,
        },
      },
      {
        xp: 100,
        expected: {
          level: 2,
          currentLevelFloorXp: 100,
          nextLevelXp: 250,
          xpIntoLevel: 0,
          xpRequiredForNext: 150,
        },
      },
      {
        xp: 249,
        expected: {
          level: 2,
          currentLevelFloorXp: 100,
          nextLevelXp: 250,
          xpIntoLevel: 149,
          xpRequiredForNext: 150,
        },
      },
      {
        xp: 250,
        expected: {
          level: 3,
          currentLevelFloorXp: 250,
          nextLevelXp: 450,
          xpIntoLevel: 0,
          xpRequiredForNext: 200,
        },
      },
      {
        xp: 1000,
        expected: {
          level: 6,
          currentLevelFloorXp: 1000,
          nextLevelXp: 1350,
          xpIntoLevel: 0,
          xpRequiredForNext: 350,
        },
      },
      {
        xp: 3250,
        expected: {
          level: 11,
          currentLevelFloorXp: 3250,
          nextLevelXp: 3850,
          xpIntoLevel: 0,
          xpRequiredForNext: 600,
        },
      },
    ])('computes exact level & progress at XP=$xp', ({ xp, expected }) => {
      expect(levelFromXp(xp)).toBe(expected.level);
      expect(getLevelProgress(xp)).toEqual(expected);
    });

    it('handles negative and non-finite XP inputs safely', () => {
      for (const bad of [-100, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        expect(levelFromXp(bad)).toBe(1);
        expect(getLevelProgress(bad)).toEqual({
          level: 1,
          currentLevelFloorXp: 0,
          nextLevelXp: 100,
          xpIntoLevel: 0,
          xpRequiredForNext: 100,
        });
      }
    });
  });

  describe('timezone-aware date, hour, and calendar day arithmetic', () => {
    it('distinguishes 02:00 grace localDate from wallClockDate and computes localHour', () => {
      // 2026-06-15 05:30 UTC == 2026-06-15 01:30 EDT in America/New_York
      const nyBeforeGrace = Date.UTC(2026, 5, 15, 5, 30, 0);
      expect(computeWallClockDate(nyBeforeGrace, 'America/New_York')).toBe('2026-06-15');
      expect(computeLocalDate(nyBeforeGrace, 'America/New_York')).toBe('2026-06-14');
      expect(computeLocalHour(nyBeforeGrace, 'America/New_York')).toBe(1);

      // 2026-06-15 06:00 UTC == 2026-06-15 02:00 EDT in America/New_York
      const nyAtGrace = Date.UTC(2026, 5, 15, 6, 0, 0);
      expect(computeWallClockDate(nyAtGrace, 'America/New_York')).toBe('2026-06-15');
      expect(computeLocalDate(nyAtGrace, 'America/New_York')).toBe('2026-06-15');
      expect(computeLocalHour(nyAtGrace, 'America/New_York')).toBe(2);
    });

    it('handles spring-forward and fall-back DST transitions accurately', () => {
      // Spring forward in America/New_York: 2026-03-08 02:00 EST -> 03:00 EDT
      const springBefore = Date.UTC(2026, 2, 8, 6, 59, 0); // 01:59 EST
      const springAfter = Date.UTC(2026, 2, 8, 7, 0, 0); // 03:00 EDT
      expect(computeLocalHour(springBefore, 'America/New_York')).toBe(1);
      expect(computeLocalDate(springBefore, 'America/New_York')).toBe('2026-03-07');
      expect(computeLocalHour(springAfter, 'America/New_York')).toBe(3);
      expect(computeLocalDate(springAfter, 'America/New_York')).toBe('2026-03-08');

      // Fall back in America/New_York: 2026-11-01 01:59 EDT -> 01:00 EST
      const fallFirst1am = Date.UTC(2026, 10, 1, 5, 30, 0); // 01:30 EDT (-2h real time = 23:30 EDT Oct 31)
      const fallSecond1am = Date.UTC(2026, 10, 1, 6, 30, 0); // 01:30 EST (-2h real time = 00:30 EDT Nov 1)
      const fallAfter2am = Date.UTC(2026, 10, 1, 7, 30, 0); // 02:30 EST (-2h real time = 01:30 EDT Nov 1)
      expect(computeLocalHour(fallFirst1am, 'America/New_York')).toBe(1);
      expect(computeLocalDate(fallFirst1am, 'America/New_York')).toBe('2026-10-31');
      expect(computeLocalHour(fallSecond1am, 'America/New_York')).toBe(1);
      expect(computeLocalDate(fallSecond1am, 'America/New_York')).toBe('2026-11-01');
      expect(computeLocalHour(fallAfter2am, 'America/New_York')).toBe(2);
      expect(computeLocalDate(fallAfter2am, 'America/New_York')).toBe('2026-11-01');
    });

    it('falls back to UTC on invalid timezones', () => {
      const utcInstant = Date.UTC(2026, 2, 15, 0, 45, 0); // 00:45 UTC
      expect(computeWallClockDate(utcInstant, 'Not/A_Zone')).toBe('2026-03-15');
      expect(computeLocalDate(utcInstant, 'Not/A_Zone')).toBe('2026-03-14');
      expect(computeLocalHour(utcInstant, '')).toBe(0);
    });

    it('computes diffCalendarDays and addCalendarDays across boundaries', () => {
      expect(diffCalendarDays('2026-03-08', '2026-03-09')).toBe(1);
      expect(diffCalendarDays('2026-03-09', '2026-03-08')).toBe(-1);
      expect(diffCalendarDays('2024-02-28', '2024-03-01')).toBe(2); // leap year
      expect(diffCalendarDays('2025-02-28', '2025-03-01')).toBe(1); // non-leap year

      expect(addCalendarDays('2026-01-01', -1)).toBe('2025-12-31');
      expect(addCalendarDays('2024-02-28', 2)).toBe('2024-03-01');
      expect(addCalendarDays('2026-10-31', 1)).toBe('2026-11-01');
    });
  });
});
