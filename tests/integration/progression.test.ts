import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Client } from '@libsql/client';
import { levelFromXp, xpForLevel } from '../../src/config/constants.js';
import { createDbClient, initSchema } from '../../src/db/client.js';
import {
  evaluateAndUnlockAchievements,
  getUserAchievements,
  listAllAchievements,
} from '../../src/db/repositories/achievementRepo.js';
import { ensureGuildSettings } from '../../src/db/repositories/guildRepo.js';
import {
  getGuildLeaderboard,
  getGuildUserLeaderboardRank,
  openVcSession,
  recordCompletedSessionIdempotent,
} from '../../src/db/repositories/sessionRepo.js';
import {
  applyStudyDayToStreak,
  getOrInitStreak,
  previewStreakRollover,
  rolloverStreakToDate,
} from '../../src/db/repositories/streakRepo.js';
import {
  addUserBonusXp,
  ensureUser,
  getUser,
} from '../../src/db/repositories/userRepo.js';
import { recordSessionProgression } from '../../src/services/progressionService.js';

describe('Phase 2 progression integration', () => {
  let client: Client;

  beforeEach(async () => {
    client = createDbClient(':memory:');
    await initSchema(client);
  });

  afterEach(() => {
    client.close();
  });

  it('migrates a Phase 1 schema idempotently without losing existing rows', async () => {
    const legacyClient = createDbClient(':memory:');
    try {
      const schemaPath = fileURLToPath(
        new URL('../../src/db/schema.sql', import.meta.url),
      );
      const fullSql = readFileSync(schemaPath, 'utf8');
      const phase1Sql = fullSql
        .replace(/^[ \t]*last_reminder_date\s+TEXT,\r?\n/m, '')
        .replace(/^[ \t]*idle_check_sent_at\s+TEXT,\r?\n/m, '')
        .replace(/^[ \t]*idle_confirmed_at\s+TEXT,\r?\n/m, '');

      await legacyClient.execute('PRAGMA foreign_keys = ON;');
      await legacyClient.executeMultiple(phase1Sql);

      const userColsBefore = await legacyClient.execute(
        'PRAGMA table_info(users);',
      );
      const sessionColsBefore = await legacyClient.execute(
        'PRAGMA table_info(study_sessions);',
      );
      expect(
        userColsBefore.rows.some((r) => String(r.name) === 'last_reminder_date'),
      ).toBe(false);
      expect(
        sessionColsBefore.rows.some(
          (r) => String(r.name) === 'idle_check_sent_at',
        ),
      ).toBe(false);
      expect(
        sessionColsBefore.rows.some(
          (r) => String(r.name) === 'idle_confirmed_at',
        ),
      ).toBe(false);

      await legacyClient.execute({
        sql: "INSERT INTO guild_settings (guild_id) VALUES ('g-p1')",
        args: [],
      });
      await legacyClient.execute({
        sql: "INSERT INTO users (user_id, username, display_name, total_focus_minutes, total_sessions) VALUES ('u-p1', 'alice', 'Alice', 50, 2)",
        args: [],
      });
      await legacyClient.execute({
        sql: `INSERT INTO study_sessions (
                user_id, guild_id, source_type, started_at, ended_at,
                local_date, duration_minutes, xp_earned, status, idempotency_key
              ) VALUES (
                'u-p1', 'g-p1', 'pomodoro', '2026-03-01T10:00:00.000Z',
                '2026-03-01T10:25:00.000Z', '2026-03-01', 25, 0, 'completed', 'p1-key'
              )`,
        args: [],
      });

      // Run initSchema twice sequentially and once concurrently
      await initSchema(legacyClient);
      await initSchema(legacyClient);
      await Promise.all([initSchema(legacyClient), initSchema(legacyClient)]);

      const userColsAfter = await legacyClient.execute(
        'PRAGMA table_info(users);',
      );
      const sessionColsAfter = await legacyClient.execute(
        'PRAGMA table_info(study_sessions);',
      );
      expect(
        userColsAfter.rows.some((r) => String(r.name) === 'last_reminder_date'),
      ).toBe(true);
      expect(
        sessionColsAfter.rows.some(
          (r) => String(r.name) === 'idle_check_sent_at',
        ),
      ).toBe(true);
      expect(
        sessionColsAfter.rows.some(
          (r) => String(r.name) === 'idle_confirmed_at',
        ),
      ).toBe(true);

      const preservedUser = await getUser(legacyClient, 'u-p1');
      expect(preservedUser?.username).toBe('alice');
      expect(preservedUser?.total_focus_minutes).toBe(50);
      expect(preservedUser?.last_reminder_date).toBeNull();

      const preservedSessions = await legacyClient.execute(
        "SELECT duration_minutes, idle_check_sent_at, idle_confirmed_at FROM study_sessions WHERE user_id = 'u-p1'",
      );
      expect(preservedSessions.rows).toHaveLength(1);
      expect(Number(preservedSessions.rows[0].duration_minutes)).toBe(25);
      expect(preservedSessions.rows[0].idle_check_sent_at).toBeNull();
      expect(preservedSessions.rows[0].idle_confirmed_at).toBeNull();
    } finally {
      legacyClient.close();
    }
  });

  describe('streakRepo', () => {
    it('initializes streak with 1 freeze token, enforces >=25m threshold, prevents same-day double counting, and earns +1 freeze per 7 days up to max 2', async () => {
      const init = await getOrInitStreak(client, 'u-streak');
      expect(init.current_streak).toBe(0);
      expect(init.longest_streak).toBe(0);
      expect(init.last_study_date).toBeNull();
      expect(init.freeze_tokens).toBe(1);
      expect(init.last_freeze_used_date).toBeNull();

      // <25m does not advance streak
      const shortDay = await applyStudyDayToStreak(
        client,
        'u-streak',
        '2026-03-01',
        24,
      );
      expect(shortDay.streakIncremented).toBe(false);
      expect(shortDay.streak.current_streak).toBe(0);

      // >=25m advances once per local day; second call on same day does not double count
      const day1First = await applyStudyDayToStreak(
        client,
        'u-streak',
        '2026-03-01',
        25,
      );
      expect(day1First.streakIncremented).toBe(true);
      expect(day1First.newStreak).toBe(1);

      const day1Second = await applyStudyDayToStreak(
        client,
        'u-streak',
        '2026-03-01',
        55,
      );
      expect(day1Second.streakIncremented).toBe(false);
      expect(day1Second.newStreak).toBe(1);

      // Days 2..7 -> day 7 earns +1 freeze (1 -> 2) and hits milestone 7
      for (let d = 2; d <= 6; d++) {
        const res = await applyStudyDayToStreak(
          client,
          'u-streak',
          `2026-03-0${d}`,
          30,
        );
        expect(res.streakIncremented).toBe(true);
        expect(res.earnedFreeze).toBe(false);
      }

      const day7 = await applyStudyDayToStreak(
        client,
        'u-streak',
        '2026-03-07',
        30,
      );
      expect(day7.streakIncremented).toBe(true);
      expect(day7.newStreak).toBe(7);
      expect(day7.earnedFreeze).toBe(true);
      expect(day7.milestoneStreakHit).toBe(7);
      expect(day7.streak.freeze_tokens).toBe(2);

      // Days 8..14 -> freeze_tokens stays capped at max 2
      for (let d = 8; d <= 14; d++) {
        const date = `2026-03-${String(d).padStart(2, '0')}`;
        await applyStudyDayToStreak(client, 'u-streak', date, 30);
      }
      const after14 = await getOrInitStreak(client, 'u-streak');
      expect(after14.current_streak).toBe(14);
      expect(after14.longest_streak).toBe(14);
      expect(after14.freeze_tokens).toBe(2);
    });

    it('consumes freeze tokens idempotently on missed days and resets current_streak when exhausted', async () => {
      await getOrInitStreak(client, 'u-freeze');
      for (let d = 1; d <= 7; d++) {
        await applyStudyDayToStreak(client, 'u-freeze', `2026-03-0${d}`, 30);
      }
      // Now streak = 7, freeze_tokens = 2, last_study_date = '2026-03-07'
      // Skip 2026-03-08 (1 missed day) and evaluate on 2026-03-09
      const pre = previewStreakRollover(
        await getOrInitStreak(client, 'u-freeze'),
        '2026-03-09',
      );
      expect(pre.changed).toBe(true);
      expect(pre.freezesUsed).toBe(1);
      expect(pre.streakBroken).toBe(false);
      expect(pre.streak.freeze_tokens).toBe(1);
      expect(pre.streak.current_streak).toBe(7);

      const roll1 = await rolloverStreakToDate(
        client,
        'u-freeze',
        '2026-03-09',
      );
      expect(roll1.changed).toBe(true);
      expect(roll1.streak.freeze_tokens).toBe(1);
      expect(roll1.streak.last_freeze_used_date).toBe('2026-03-08');

      // Idempotent second rollover on same date
      const roll2 = await rolloverStreakToDate(
        client,
        'u-freeze',
        '2026-03-09',
      );
      expect(roll2.changed).toBe(false);
      expect(roll2.streak.freeze_tokens).toBe(1);
      expect(roll2.streak.current_streak).toBe(7);

      // Study on 2026-03-09 extends streak to 8
      const day9 = await applyStudyDayToStreak(
        client,
        'u-freeze',
        '2026-03-09',
        25,
      );
      expect(day9.newStreak).toBe(8);

      // Skip 2026-03-10 and 2026-03-11 (2 missed days, only 1 freeze token left) -> resets on 2026-03-12
      const broken = await rolloverStreakToDate(
        client,
        'u-freeze',
        '2026-03-12',
      );
      expect(broken.changed).toBe(true);
      expect(broken.streakBroken).toBe(true);
      expect(broken.freezesUsed).toBe(1);
      expect(broken.streak.freeze_tokens).toBe(0);
      expect(broken.streak.current_streak).toBe(0);
      expect(broken.streak.longest_streak).toBe(8);

      // Studying on 2026-03-12 restarts streak at 1 while keeping longest_streak = 8
      const restart = await applyStudyDayToStreak(
        client,
        'u-freeze',
        '2026-03-12',
        30,
      );
      expect(restart.newStreak).toBe(1);
      expect(restart.streak.longest_streak).toBe(8);
    });

    it('excludes recovered_stale VC sessions from streak advancement and XP', async () => {
      await ensureGuildSettings(client, 'g1');
      await ensureUser(client, 'u-stale');
      const opened = await openVcSession(client, {
        userId: 'u-stale',
        guildId: 'g1',
        channelId: 'vc-1',
        startedAt: '2026-03-10T10:00:00.000Z',
      });
      expect(opened.opened).toBe(true);

      const res = await recordSessionProgression(client, {
        kind: 'vc_close',
        sessionId: opened.sessionId!,
        userId: 'u-stale',
        guildId: 'g1',
        endedAt: '2026-03-10T10:30:00.000Z',
        localDateRefMs: Date.UTC(2026, 2, 10, 10, 30, 0),
        durationMinutes: 30,
        status: 'recovered_stale',
      });
      expect(res).toBeNull();

      const streak = await getOrInitStreak(client, 'u-stale');
      expect(streak.current_streak).toBe(0);
      expect(streak.last_study_date).toBeNull();

      const user = await getUser(client, 'u-stale');
      expect(user?.total_focus_minutes).toBe(30);
      expect(user?.total_sessions).toBe(1);
      expect(user?.total_xp).toBe(0);
    });
  });

  describe('achievementRepo', () => {
    it('evaluates and unlocks all 16 seeded achievements idempotently and updates user XP/level', async () => {
      await ensureGuildSettings(client, 'g-ach');
      await ensureUser(client, 'u-ach');

      const catalog = await listAllAchievements(client);
      expect(catalog).toHaveLength(16);

      // Verify <20m coworking and >=50m voice do NOT satisfy group_study or deep_work
      await recordCompletedSessionIdempotent(client, {
        userId: 'u-ach',
        guildId: 'g-ach',
        sourceType: 'pomodoro',
        isCoworking: true,
        startedAt: '2026-03-01T10:00:00.000Z',
        endedAt: '2026-03-01T10:15:00.000Z',
        localDate: '2026-03-01',
        durationMinutes: 15,
        xpEarned: 15,
        idempotencyKey: 'short-cowork',
      });
      await recordCompletedSessionIdempotent(client, {
        userId: 'u-ach',
        guildId: 'g-ach',
        sourceType: 'voice',
        isCoworking: false,
        startedAt: '2026-03-01T11:00:00.000Z',
        endedAt: '2026-03-01T12:30:00.000Z',
        localDate: '2026-03-01',
        durationMinutes: 90,
        xpEarned: 90,
        idempotencyKey: 'long-voice-not-deep-pomo',
      });

      const noneUnlocked = await evaluateAndUnlockAchievements(client, {
        userId: 'u-ach',
      });
      expect(noneUnlocked.newlyUnlocked).toHaveLength(0);

      // Seed qualifying stats/sessions across all 4 pillars to unlock all 16 achievements
      await client.execute({
        sql: `UPDATE users SET total_focus_minutes = 60000 WHERE user_id = 'u-ach'`,
        args: [],
      });
      await getOrInitStreak(client, 'u-ach');
      await client.execute({
        sql: `UPDATE streaks SET current_streak = 100, longest_streak = 100 WHERE user_id = 'u-ach'`,
        args: [],
      });

      for (let i = 1; i <= 200; i++) {
        await recordCompletedSessionIdempotent(client, {
          userId: 'u-ach',
          guildId: 'g-ach',
          sourceType: i <= 25 ? 'pomodoro' : 'voice',
          isCoworking: true,
          startedAt: '2026-03-02T10:00:00.000Z',
          endedAt: '2026-03-02T11:30:00.000Z',
          localDate: '2026-03-02',
          durationMinutes: i === 1 ? 90 : i <= 25 ? 50 : 20,
          xpEarned: 20,
          idempotencyKey: `ach-seed-${i}`,
        });
      }

      const eval1 = await evaluateAndUnlockAchievements(client, {
        userId: 'u-ach',
      });
      expect(eval1.newlyUnlocked).toHaveLength(16);

      const expectedAllIds = catalog.map((a) => a.achievement_id).sort();
      expect(
        eval1.newlyUnlocked.map((a) => a.achievement_id).sort(),
      ).toEqual(expectedAllIds);

      const expectedBonusSum = catalog.reduce((sum, a) => sum + a.xp_reward, 0);
      expect(eval1.totalBonusXp).toBe(expectedBonusSum);

      // Apply bonus XP and verify level recomputation
      const updatedUser = await addUserBonusXp(
        client,
        'u-ach',
        eval1.totalBonusXp,
      );
      expect(updatedUser.total_xp).toBe(expectedBonusSum);
      expect(updatedUser.level).toBe(levelFromXp(expectedBonusSum));

      // ON CONFLICT DO NOTHING idempotency on repeated evaluation
      const eval2 = await evaluateAndUnlockAchievements(client, {
        userId: 'u-ach',
      });
      expect(eval2.newlyUnlocked).toHaveLength(0);
      expect(eval2.totalBonusXp).toBe(0);

      const unlockedRows = await getUserAchievements(client, 'u-ach');
      expect(unlockedRows).toHaveLength(16);
    });
  });

  describe('progressionService.recordSessionProgression', () => {
    it('records session XP separately from achievement bonus XP, detects milestone levels 5 and 10, and enforces idempotency', async () => {
      await ensureGuildSettings(client, 'g-prog');
      await ensureUser(client, 'u-prog');

      // Seed user to 680 XP (level 4; level 5 threshold is xpForLevel(4) = 700)
      await client.execute({
        sql: `UPDATE users SET total_xp = 680, level = 4 WHERE user_id = 'u-prog'`,
        args: [],
      });

      const tx = await client.transaction('write');
      const resLevel5 = await recordSessionProgression(tx, {
        kind: 'pomodoro',
        userId: 'u-prog',
        guildId: 'g-prog',
        pomodoroId: null,
        channelId: 'ch-1',
        isCoworking: true,
        isFullCycle: true,
        startedAt: '2026-03-10T10:00:00.000Z',
        endedAt: '2026-03-10T10:50:00.000Z',
        localDateRefMs: Date.UTC(2026, 2, 10, 10, 50, 0),
        durationMinutes: 50,
        idempotencyKey: 'prog-lvl5',
      });
      await tx.commit();

      expect(resLevel5).not.toBeNull();
      // Session XP: 50 + 15 cycle + 10 coworking = 75
      expect(resLevel5!.xpEarned).toBe(75);
      // Unlocks cowork_1 (+25) and deep_50_1 (+30) => 55 bonus XP
      expect(resLevel5!.achievementBonusXp).toBe(55);
      expect(resLevel5!.totalXpAfter).toBe(680 + 75 + 55); // 810
      expect(resLevel5!.oldLevel).toBe(4);
      expect(resLevel5!.newLevel).toBe(5);
      expect(resLevel5!.milestoneLevelsReached).toEqual([5]);

      const sessionRow = await client.execute({
        sql: 'SELECT xp_earned FROM study_sessions WHERE session_id = ?',
        args: [resLevel5!.sessionId],
      });
      // study_sessions.xp_earned holds session XP only (excluding achievement bonus)
      expect(Number(sessionRow.rows[0].xp_earned)).toBe(75);

      // Duplicate idempotencyKey returns null and mutates nothing
      const dup = await recordSessionProgression(client, {
        kind: 'pomodoro',
        userId: 'u-prog',
        guildId: 'g-prog',
        isCoworking: true,
        isFullCycle: true,
        startedAt: '2026-03-10T10:00:00.000Z',
        endedAt: '2026-03-10T10:50:00.000Z',
        localDateRefMs: Date.UTC(2026, 2, 10, 10, 50, 0),
        durationMinutes: 50,
        idempotencyKey: 'prog-lvl5',
      });
      expect(dup).toBeNull();

      // Advance user near level 10 threshold (xpForLevel(9) = 2700)
      await client.execute({
        sql: `UPDATE users SET total_xp = ?, level = 9 WHERE user_id = 'u-prog'`,
        args: [xpForLevel(9) - 10],
      });

      const resLevel10 = await recordSessionProgression(client, {
        kind: 'pomodoro',
        userId: 'u-prog',
        guildId: 'g-prog',
        isCoworking: false,
        isFullCycle: false,
        startedAt: '2026-03-11T10:00:00.000Z',
        endedAt: '2026-03-11T10:25:00.000Z',
        localDateRefMs: Date.UTC(2026, 2, 11, 10, 25, 0),
        durationMinutes: 25,
        idempotencyKey: 'prog-lvl10',
      });
      expect(resLevel10).not.toBeNull();
      expect(resLevel10!.oldLevel).toBe(9);
      expect(resLevel10!.newLevel).toBe(10);
      expect(resLevel10!.milestoneLevelsReached).toEqual([10]);
    });
  });

  describe('sessionRepo leaderboard queries', () => {
    it('ranks guild members by Daily/Weekly/All-Time and Hours vs XP with deterministic tie-breakers', async () => {
      await ensureGuildSettings(client, 'g-lb');
      await ensureGuildSettings(client, 'g-other');
      await ensureUser(client, 'u-alpha', 'alpha', 'Alpha');
      await ensureUser(client, 'u-beta', 'beta', 'Beta');
      await ensureUser(client, 'u-gamma', 'gamma', 'Gamma');

      // Give u-gamma huge achievement bonus XP on users.total_xp (must NOT affect session XP leaderboard)
      await client.execute({
        sql: "UPDATE users SET total_xp = 99999, level = 20 WHERE user_id = 'u-gamma'",
        args: [],
      });

      const nowMs = Date.UTC(2026, 2, 15, 16, 0, 0);

      // Today (2026-03-15):
      // u-alpha: 60m, 60 XP
      await recordCompletedSessionIdempotent(client, {
        userId: 'u-alpha',
        guildId: 'g-lb',
        sourceType: 'pomodoro',
        isCoworking: false,
        startedAt: '2026-03-15T10:00:00.000Z',
        endedAt: '2026-03-15T11:00:00.000Z',
        localDate: '2026-03-15',
        durationMinutes: 60,
        xpEarned: 60,
        idempotencyKey: 'lb-a-1',
      });
      // u-beta: 60m, 85 XP (tie on hours with alpha, higher XP!)
      await recordCompletedSessionIdempotent(client, {
        userId: 'u-beta',
        guildId: 'g-lb',
        sourceType: 'pomodoro',
        isCoworking: true,
        startedAt: '2026-03-15T12:00:00.000Z',
        endedAt: '2026-03-15T13:00:00.000Z',
        localDate: '2026-03-15',
        durationMinutes: 60,
        xpEarned: 85,
        idempotencyKey: 'lb-b-1',
      });
      // u-gamma: 40m, 100 XP today (fewer hours than alpha/beta, highest XP!)
      await recordCompletedSessionIdempotent(client, {
        userId: 'u-gamma',
        guildId: 'g-lb',
        sourceType: 'pomodoro',
        isCoworking: true,
        startedAt: '2026-03-15T14:00:00.000Z',
        endedAt: '2026-03-15T14:40:00.000Z',
        localDate: '2026-03-15',
        durationMinutes: 40,
        xpEarned: 100,
        idempotencyKey: 'lb-g-1',
      });

      // 4 days ago (2026-03-11, inside weekly 7d): u-alpha +50m, +50 XP
      await recordCompletedSessionIdempotent(client, {
        userId: 'u-alpha',
        guildId: 'g-lb',
        sourceType: 'voice',
        isCoworking: false,
        startedAt: '2026-03-11T10:00:00.000Z',
        endedAt: '2026-03-11T10:50:00.000Z',
        localDate: '2026-03-11',
        durationMinutes: 50,
        xpEarned: 50,
        idempotencyKey: 'lb-a-week',
      });

      // 20 days ago (2026-02-23, all-time only): u-gamma +300m, +300 XP
      await recordCompletedSessionIdempotent(client, {
        userId: 'u-gamma',
        guildId: 'g-lb',
        sourceType: 'pomodoro',
        isCoworking: false,
        startedAt: '2026-02-23T10:00:00.000Z',
        endedAt: '2026-02-23T15:00:00.000Z',
        localDate: '2026-02-23',
        durationMinutes: 300,
        xpEarned: 300,
        idempotencyKey: 'lb-g-old',
      });

      // Other guild session (must not leak into g-lb)
      await recordCompletedSessionIdempotent(client, {
        userId: 'u-beta',
        guildId: 'g-other',
        sourceType: 'pomodoro',
        isCoworking: false,
        startedAt: '2026-03-15T15:00:00.000Z',
        endedAt: '2026-03-15T15:50:00.000Z',
        localDate: '2026-03-15',
        durationMinutes: 50,
        xpEarned: 50,
        idempotencyKey: 'lb-other-guild',
      });

      // Daily sorted by hours: beta (60m, 85xp) > alpha (60m, 60xp) > gamma (40m, 100xp)
      const dailyHours = await getGuildLeaderboard(client, {
        guildId: 'g-lb',
        period: 'daily',
        sortBy: 'hours',
        nowMs,
      });
      expect(dailyHours.entries.map((e) => [e.rank, e.userId, e.totalMinutes, e.totalXp])).toEqual([
        [1, 'u-beta', 60, 85],
        [2, 'u-alpha', 60, 60],
        [3, 'u-gamma', 40, 100],
      ]);

      // Daily sorted by XP: gamma (100xp) > beta (85xp) > alpha (60xp)
      const dailyXp = await getGuildLeaderboard(client, {
        guildId: 'g-lb',
        period: 'daily',
        sortBy: 'xp',
        nowMs,
      });
      expect(dailyXp.entries.map((e) => [e.rank, e.userId, e.totalXp])).toEqual([
        [1, 'u-gamma', 100],
        [2, 'u-beta', 85],
        [3, 'u-alpha', 60],
      ]);

      // Weekly sorted by hours: alpha (110m) > beta (60m) > gamma (40m)
      const weeklyHours = await getGuildLeaderboard(client, {
        guildId: 'g-lb',
        period: 'weekly',
        sortBy: 'hours',
        nowMs,
      });
      expect(weeklyHours.entries.map((e) => [e.userId, e.totalMinutes])).toEqual([
        ['u-alpha', 110],
        ['u-beta', 60],
        ['u-gamma', 40],
      ]);

      // All-Time sorted by hours: gamma (340m, 400xp) > alpha (110m) > beta (60m)
      const allHours = await getGuildLeaderboard(client, {
        guildId: 'g-lb',
        period: 'all',
        sortBy: 'hours',
        nowMs,
      });
      expect(allHours.entries.map((e) => [e.userId, e.totalMinutes, e.totalXp])).toEqual([
        ['u-gamma', 340, 400],
        ['u-alpha', 110, 110],
        ['u-beta', 60, 85],
      ]);

      // Tie-breaker by userId ASC when both totalMinutes and totalXp are equal
      await ensureGuildSettings(client, 'g-tie');
      await ensureUser(client, 'u-tie-a');
      await ensureUser(client, 'u-tie-b');
      await recordCompletedSessionIdempotent(client, {
        userId: 'u-tie-b',
        guildId: 'g-tie',
        sourceType: 'pomodoro',
        isCoworking: false,
        startedAt: '2026-03-15T10:00:00.000Z',
        endedAt: '2026-03-15T10:25:00.000Z',
        localDate: '2026-03-15',
        durationMinutes: 25,
        xpEarned: 25,
        idempotencyKey: 'tie-b',
      });
      await recordCompletedSessionIdempotent(client, {
        userId: 'u-tie-a',
        guildId: 'g-tie',
        sourceType: 'pomodoro',
        isCoworking: false,
        startedAt: '2026-03-15T10:00:00.000Z',
        endedAt: '2026-03-15T10:25:00.000Z',
        localDate: '2026-03-15',
        durationMinutes: 25,
        xpEarned: 25,
        idempotencyKey: 'tie-a',
      });
      const tieRes = await getGuildLeaderboard(client, {
        guildId: 'g-tie',
        period: 'daily',
        sortBy: 'hours',
        nowMs,
      });
      expect(tieRes.entries.map((e) => e.userId)).toEqual(['u-tie-a', 'u-tie-b']);

      // User rank lookup & pagination clamping
      const alphaRank = await getGuildUserLeaderboardRank(client, {
        guildId: 'g-lb',
        userId: 'u-alpha',
        period: 'weekly',
        sortBy: 'hours',
        nowMs,
      });
      expect(alphaRank).toEqual({
        rank: 1,
        totalCount: 3,
        totalMinutes: 110,
        totalXp: 110,
        sessionCount: 2,
      });

      const unranked = await getGuildUserLeaderboardRank(client, {
        guildId: 'g-lb',
        userId: 'u-tie-a',
        period: 'daily',
        sortBy: 'hours',
        nowMs,
      });
      expect(unranked).toBeNull();

      const paged = await getGuildLeaderboard(client, {
        guildId: 'g-lb',
        period: 'daily',
        sortBy: 'hours',
        page: 99,
        pageSize: 2,
        nowMs,
      });
      expect(paged.page).toBe(2);
      expect(paged.totalPages).toBe(2);
      expect(paged.entries).toHaveLength(1);
      expect(paged.entries[0].rank).toBe(3);
    });
  });
});
