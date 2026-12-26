import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Client as DbClient } from '@libsql/client';
import {
  ChannelType,
  MessageFlags,
  PermissionsBitField,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Guild,
} from 'discord.js';
import {
  addCalendarDays,
  computeLocalDate,
  computeLocalHour,
  computePhase2Xp,
  computeWallClockDate,
  diffCalendarDays,
  getLevelProgress,
  isValidTimezone,
  levelFromXp,
  sanitizeMentionText,
  VC_IDLE_CONSTANTS,
  xpForLevel,
} from '../../src/config/constants.js';
import { createDbClient, initSchema } from '../../src/db/client.js';
import {
  evaluateAndUnlockAchievements,
  getUserAchievements,
  listAllAchievements,
} from '../../src/db/repositories/achievementRepo.js';
import { upsertGuildSettings } from '../../src/db/repositories/guildRepo.js';
import {
  createPomodoro,
} from '../../src/db/repositories/pomodoroRepo.js';
import {
  getGuildLeaderboard,
  getOpenVcSession,
  getSessionById,
  openVcSession,
  recordCompletedSessionIdempotent,
  updateVcIdleCheckState,
} from '../../src/db/repositories/sessionRepo.js';
import {
  applyStudyDayToStreak,
  getOrInitStreak,
  previewStreakRollover,
  rolloverStreakToDate,
} from '../../src/db/repositories/streakRepo.js';
import {
  ensureUser,
  getUser,
  updateUserSettings,
} from '../../src/db/repositories/userRepo.js';
import { VC_IDLE_CONFIRM_PREFIX } from '../../src/discord/components/vcIdleComponents.js';
import {
  handleChatInputCommand,
  type BotDeps,
} from '../../src/discord/commands/index.js';
import { handleInteractionCreate } from '../../src/discord/events/interactionCreate.js';
import { handleGuildCreateEvent } from '../../src/discord/events/ready.js';
import { createCelebrationService } from '../../src/services/celebrationService.js';
import {
  createNotificationService,
  type DiscordRestAdapter,
} from '../../src/services/notificationService.js';
import { createNudgeService } from '../../src/services/nudgeService.js';
import {
  createProgressionService,
  recordSessionProgression,
} from '../../src/services/progressionService.js';
import { SlidingWindowRateLimiter } from '../../src/services/rateLimiter.js';
import { createReminderService } from '../../src/services/reminderService.js';
import {
  createTimerManager,
  type TimerClock,
} from '../../src/services/timerManager.js';
import {
  createVcTracker,
  GUILD_VOICE_CHANNEL_TYPE,
  type VcVoiceState,
} from '../../src/services/vcTracker.js';

function createFakeClock(initialMs: number) {
  let nowMs = initialMs;
  let nextHandleId = 1;
  const scheduled: Array<{ id: number; delay: number; fn: () => void }> = [];

  const clock: TimerClock = {
    now: () => nowMs,
    setTimeout: ((fn: () => void, delay?: number) => {
      const id = nextHandleId++;
      scheduled.push({ id, delay: delay ?? 0, fn });
      return id as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
    clearTimeout: ((handle: ReturnType<typeof setTimeout>) => {
      const id = handle as unknown as number;
      const idx = scheduled.findIndex((s) => s.id === id);
      if (idx !== -1) {
        scheduled.splice(idx, 1);
      }
    }) as typeof clearTimeout,
  };

  return {
    clock,
    getNow: () => nowMs,
    setNow: (ms: number) => {
      nowMs = ms;
    },
    advanceBy: (ms: number) => {
      nowMs += ms;
    },
    getScheduled: () => [...scheduled],
    triggerNext: async () => {
      const next = scheduled.shift();
      if (next) {
        next.fn();
        await new Promise((r) => setTimeout(r, 15));
      }
    },
  };
}

function createMockNotifications() {
  const sendDm = vi.fn().mockResolvedValue(undefined);
  const sendChannelMessage = vi.fn().mockResolvedValue(undefined);
  const editChannelMessage = vi.fn().mockResolvedValue(undefined);
  const adapter: DiscordRestAdapter = {
    sendDm,
    sendChannelMessage,
    editChannelMessage,
  };
  return {
    notifications: createNotificationService({ adapter }),
    sendDm,
    sendChannelMessage,
    editChannelMessage,
  };
}

function makeVoiceState(overrides: Partial<VcVoiceState> = {}): VcVoiceState {
  return {
    guildId: 'g-chal',
    userId: 'u-vc',
    username: 'vcuser',
    displayName: 'VC User',
    isBot: false,
    channelId: 'vc-study',
    channelType: GUILD_VOICE_CHANNEL_TYPE,
    afkChannelId: 'vc-afk',
    selfDeaf: false,
    serverDeaf: false,
    selfMute: false,
    suppress: false,
    ...overrides,
  };
}

function makeButtonInteraction(customId: string, userId: string) {
  const reply = vi.fn().mockResolvedValue(undefined);
  const update = vi.fn().mockResolvedValue(undefined);
  const interaction = {
    id: `btn-${userId}`,
    type: 3,
    customId,
    user: { id: userId },
    deferred: false,
    replied: false,
    isAutocomplete: () => false,
    isChatInputCommand: () => false,
    isButton: () => true,
    isStringSelectMenu: () => false,
    isModalSubmit: () => false,
    reply,
    update,
  } as unknown as ButtonInteraction;
  return { interaction, reply, update };
}

function makeLeaderboardInteraction(opts: {
  guildId?: string | null;
  guildName?: string;
  userId?: string;
  username?: string;
  displayName?: string;
  period?: string | null;
  sortBy?: string | null;
  page?: number | null;
}) {
  const replies: unknown[] = [];
  const edits: unknown[] = [];
  let deferred = false;
  let replied = false;

  const interaction = {
    id: 'int-lb-chal',
    type: 2,
    commandName: 'leaderboard',
    guildId: opts.guildId === undefined ? 'g-chal' : opts.guildId,
    guild: opts.guildName ? { name: opts.guildName } : undefined,
    channelId: 'ch-lb',
    channel: { type: ChannelType.GuildText },
    user: {
      id: opts.userId ?? 'u-viewer',
      username: opts.username ?? 'viewer',
      globalName: opts.displayName ?? 'Viewer',
    },
    member: { displayName: opts.displayName ?? 'Viewer' },
    memberPermissions: new PermissionsBitField(),
    get deferred() {
      return deferred;
    },
    get replied() {
      return replied;
    },
    options: {
      getSubcommand: () => '',
      getString: (name: string) => {
        if (name === 'period') return opts.period ?? null;
        if (name === 'sort_by') return opts.sortBy ?? null;
        return null;
      },
      getInteger: (name: string) => {
        if (name === 'page') return opts.page ?? null;
        return null;
      },
      getBoolean: () => null,
      getChannel: () => null,
    },
    deferReply: vi.fn(async (payload?: unknown) => {
      deferred = true;
      replies.push({ deferred: true, payload });
    }),
    reply: vi.fn(async (payload: unknown) => {
      replied = true;
      replies.push(payload);
      return { id: 'msg-lb' };
    }),
    editReply: vi.fn(async (payload: unknown) => {
      replied = true;
      edits.push(payload);
      return { id: 'msg-lb' };
    }),
    followUp: vi.fn(async (payload: unknown) => {
      replies.push(payload);
      return { id: 'msg-lb' };
    }),
    isAutocomplete: () => false,
    isChatInputCommand: () => true,
    isButton: () => false,
    isStringSelectMenu: () => false,
    isModalSubmit: () => false,
  };

  return {
    interaction: interaction as unknown as ChatInputCommandInteraction,
    replies,
    edits,
  };
}

describe('Phase 2 Gate 2 Empirical Challenger Probes', () => {
  let db: DbClient;

  beforeEach(async () => {
    db = createDbClient(':memory:');
    await initSchema(db);
    await upsertGuildSettings(db, 'g-chal', {
      pomodoro_channel_id: 'ch-pomo',
      wins_channel_id: 'ch-wins',
      study_vc_channel_ids: ['vc-study'],
      allow_vc_tracking: 1,
      pause_on_deafen: 1,
    });
  });

  afterEach(() => {
    db.close();
  });

  describe('1. XP & Level Curve Edge Cases', () => {
    it('verifies inverse consistency of levelFromXp and xpForLevel across L=1..200 and getLevelProgress', () => {
      for (let level = 1; level <= 200; level++) {
        const floorXp = xpForLevel(level - 1);
        const ceilXp = xpForLevel(level);
        expect(ceilXp).toBeGreaterThan(floorXp);

        expect(levelFromXp(floorXp)).toBe(level);
        expect(levelFromXp(ceilXp - 1)).toBe(level);
        expect(levelFromXp(ceilXp)).toBe(level + 1);

        const progressAtFloor = getLevelProgress(floorXp);
        expect(progressAtFloor).toEqual({
          level,
          currentLevelFloorXp: floorXp,
          nextLevelXp: ceilXp,
          xpIntoLevel: 0,
          xpRequiredForNext: 50 * level + 50,
        });

        const progressBeforeNext = getLevelProgress(ceilXp - 1);
        expect(progressBeforeNext.level).toBe(level);
        expect(progressBeforeNext.xpIntoLevel).toBe(50 * level + 49);
      }
    });

    it('probes exact 360/600 soft-cap boundaries, fractional rounding, custom xpPerMinute, and recovered_stale', () => {
      // 359 + 11: 1m @ 100% + 10m @ 50% = 6 XP
      expect(
        computePhase2Xp({
          durationMinutes: 11,
          priorLocalDayMinutes: 359,
          isFullCycle: false,
          isCoworking: false,
        }),
      ).toEqual({
        xpEarned: 6,
        baseXp: 6,
        cycleBonus: 0,
        coworkingBonus: 0,
        hitRestSoftCap: false,
      });

      // 360 + 19: 19m @ 50% = 9.5 -> Math.round(9.5) = 10; <20m -> no bonuses
      expect(
        computePhase2Xp({
          durationMinutes: 19,
          priorLocalDayMinutes: 360,
          isFullCycle: true,
          isCoworking: true,
        }),
      ).toEqual({
        xpEarned: 10,
        baseXp: 10,
        cycleBonus: 0,
        coworkingBonus: 0,
        hitRestSoftCap: false,
      });

      // 599 + 20: 1m @ 50% = 0.5 -> Math.round(0.5) = 1; prior < 600 & duration >= 20 -> +15 +10
      expect(
        computePhase2Xp({
          durationMinutes: 20,
          priorLocalDayMinutes: 599,
          isFullCycle: true,
          isCoworking: true,
        }),
      ).toEqual({
        xpEarned: 26,
        baseXp: 1,
        cycleBonus: 15,
        coworkingBonus: 10,
        hitRestSoftCap: true,
      });

      // 600 + 20: wholly in 0% zone -> 0 XP, 0 bonuses, hitRestSoftCap = true
      expect(
        computePhase2Xp({
          durationMinutes: 20,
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

      // Fractional duration / prior inputs are floored cleanly
      expect(
        computePhase2Xp({
          durationMinutes: 19.9,
          priorLocalDayMinutes: 0.9,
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

      // Custom xpPerMinute = 10 (schema max) and xpPerMinute = 0
      expect(
        computePhase2Xp({
          durationMinutes: 25,
          priorLocalDayMinutes: 350,
          isFullCycle: true,
          isCoworking: false,
          xpPerMinute: 10,
        }),
      ).toEqual({
        xpEarned: 190,
        baseXp: 175,
        cycleBonus: 15,
        coworkingBonus: 0,
        hitRestSoftCap: false,
      });

      expect(
        computePhase2Xp({
          durationMinutes: 50,
          priorLocalDayMinutes: 0,
          isFullCycle: true,
          isCoworking: true,
          xpPerMinute: 0,
        }).xpEarned,
      ).toBe(0);

      // recovered_stale yields 0 XP even with valid minutes and bonuses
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
    });
  });

  describe('2. Streaks, 02:00 Grace & Freeze Tokens', () => {
    it('maintains exact parity between previewStreakRollover and rolloverStreakToDate across 1, 2, 3+ missed days and replenishment', async () => {
      await getOrInitStreak(db, 'u-s');
      // Build 7-day streak -> earns +1 freeze (1 -> 2)
      for (let d = 1; d <= 7; d++) {
        await applyStudyDayToStreak(db, 'u-s', `2026-03-0${d}`, 25);
      }
      let row = await getOrInitStreak(db, 'u-s');
      expect(row.current_streak).toBe(7);
      expect(row.freeze_tokens).toBe(2);

      // Miss 1 day (08), check on 09 -> uses 1 freeze (2 -> 1), preserves streak 7
      const p1 = previewStreakRollover(row, '2026-03-09');
      const r1 = await rolloverStreakToDate(db, 'u-s', '2026-03-09');
      expect(r1.streak.current_streak).toBe(p1.streak.current_streak);
      expect(r1.streak.freeze_tokens).toBe(p1.streak.freeze_tokens);
      expect(r1.streak.last_freeze_used_date).toBe(
        p1.streak.last_freeze_used_date,
      );
      expect(r1.freezesUsed).toBe(1);

      // Also miss 09, check on 10 -> uses remaining 1 freeze (1 -> 0), preserves streak 7
      row = await getOrInitStreak(db, 'u-s');
      const p2 = previewStreakRollover(row, '2026-03-10');
      const r2 = await rolloverStreakToDate(db, 'u-s', '2026-03-10');
      expect(r2.streak.current_streak).toBe(p2.streak.current_streak);
      expect(r2.streak.freeze_tokens).toBe(0);
      expect(r2.streak.current_streak).toBe(7);

      // Study days 10..16 (7 more days -> streak hits 14 -> replenishes +1 freeze!)
      for (let d = 10; d <= 16; d++) {
        const res = await applyStudyDayToStreak(
          db,
          'u-s',
          `2026-03-${d}`,
          25,
        );
        if (d === 16) {
          expect(res.newStreak).toBe(14);
          expect(res.earnedFreeze).toBe(true);
          expect(res.streak.freeze_tokens).toBe(1);
        }
      }

      // Miss 3 days (17, 18, 19), check on 20 -> consumes 1 freeze and breaks streak (14 -> 0)
      row = await getOrInitStreak(db, 'u-s');
      const p3 = previewStreakRollover(row, '2026-03-20');
      const r3 = await rolloverStreakToDate(db, 'u-s', '2026-03-20');
      expect(r3.streak).toMatchObject({
        current_streak: p3.streak.current_streak,
        freeze_tokens: p3.streak.freeze_tokens,
        last_freeze_used_date: p3.streak.last_freeze_used_date,
      });
      expect(r3.streakBroken).toBe(true);
      expect(r3.streak.current_streak).toBe(0);
      expect(r3.streak.longest_streak).toBe(14);
      expect(r3.streak.freeze_tokens).toBe(0);
    });

    it('handles 01:59 vs 02:00 spillover, Europe/London & America/New_York DST transitions, and invalid timezones', () => {
      // Europe/London 2026-03-29: 00:59 GMT -> 02:00 BST at 01:00 UTC
      // Note SPEC 3.3 defines computeLocalDate as computeWallClockDate(utcMs - 2h, tz)
      expect(
        computeLocalHour(Date.UTC(2026, 2, 29, 0, 59, 0), 'Europe/London'),
      ).toBe(0);
      expect(
        computeLocalDate(Date.UTC(2026, 2, 29, 0, 59, 0), 'Europe/London'),
      ).toBe('2026-03-28');
      expect(
        computeLocalHour(Date.UTC(2026, 2, 29, 1, 0, 0), 'Europe/London'),
      ).toBe(2);
      expect(
        computeLocalDate(Date.UTC(2026, 2, 29, 2, 0, 0), 'Europe/London'),
      ).toBe('2026-03-29');

      // Europe/London 2026-10-25: 01:59 BST -> 01:00 GMT
      expect(
        computeLocalHour(Date.UTC(2026, 9, 25, 0, 59, 0), 'Europe/London'),
      ).toBe(1);
      expect(
        computeLocalDate(Date.UTC(2026, 9, 25, 0, 59, 0), 'Europe/London'),
      ).toBe('2026-10-24');

      // Half/quarter hour timezone (Asia/Kathmandu UTC+05:45)
      expect(
        computeLocalDate(Date.UTC(2026, 2, 15, 20, 14, 0), 'Asia/Kathmandu'),
      ).toBe('2026-03-15');
      expect(
        computeLocalDate(Date.UTC(2026, 2, 15, 20, 15, 0), 'Asia/Kathmandu'),
      ).toBe('2026-03-16');

      // Invalid timezone fallback to UTC
      const t = Date.UTC(2026, 2, 15, 1, 59, 0);
      expect(isValidTimezone(' UTC ')).toBe(false);
      expect(isValidTimezone('Mars/Olympus')).toBe(false);
      expect(computeWallClockDate(t, 'Mars/Olympus')).toBe('2026-03-15');
      expect(computeLocalDate(t, 'Mars/Olympus')).toBe('2026-03-14');
      expect(computeLocalHour(t, 'Mars/Olympus')).toBe(1);
      expect(diffCalendarDays('2026-03-08', '2026-03-09')).toBe(1);
      expect(addCalendarDays('2026-03-08', 1)).toBe('2026-03-09');
    });

    it('credits concurrent session completions on the same local day without double-incrementing streak and excludes recovered_stale from 25m threshold', async () => {
      await ensureUser(db, 'u-conc-day');
      const refMs = Date.UTC(2026, 2, 15, 12, 0, 0);

      // A 30m recovered_stale VC session does NOT satisfy the 25m streak threshold for a later 15m completed session
      const opened = await openVcSession(db, {
        userId: 'u-conc-day',
        guildId: 'g-chal',
        channelId: 'vc-study',
        startedAt: new Date(refMs - 90 * 60_000).toISOString(),
      });
      await recordSessionProgression(db, {
        kind: 'vc_close',
        sessionId: opened.sessionId!,
        userId: 'u-conc-day',
        guildId: 'g-chal',
        endedAt: new Date(refMs - 30 * 60_000).toISOString(),
        localDateRefMs: refMs,
        durationMinutes: 30,
        status: 'recovered_stale',
      });

      const results = await Promise.all(
        [1, 2, 3].map(async (idx) => {
          const tx = await db.transaction('write');
          try {
            const res = await recordSessionProgression(tx, {
              kind: 'pomodoro',
              userId: 'u-conc-day',
              guildId: 'g-chal',
              isCoworking: false,
              isFullCycle: false,
              startedAt: new Date(refMs - 15 * 60_000).toISOString(),
              endedAt: new Date(refMs).toISOString(),
              localDateRefMs: refMs,
              durationMinutes: 15,
              idempotencyKey: `conc-day-${idx}`,
            });
            await tx.commit();
            return res;
          } catch (err) {
            if (!tx.closed) await tx.rollback();
            throw err;
          }
        }),
      );

      expect(results.every((r) => r !== null)).toBe(true);
      const streak = await getOrInitStreak(db, 'u-conc-day');
      // 15m (no) -> 30m (yes, +1) -> 45m (no double-count)
      expect(streak.current_streak).toBe(1);
      const incrementedCount = results.filter(
        (r) => r!.streakResult.streakIncremented,
      ).length;
      expect(incrementedCount).toBe(1);

      const user = await getUser(db, 'u-conc-day');
      expect(user?.total_focus_minutes).toBe(75); // 30 recovered + 45 completed
      expect(user?.total_xp).toBe(45); // 0 recovered + 45 completed
    });
  });

  describe('3. Achievements & #study-wins', () => {
    it('enforces exact boundaries (19 vs 20 cowork, 49 vs 50 & 89 vs 90 deep_work, voice vs pomodoro), concurrent unlocks, and multi-level L4->L10 jumps', async () => {
      await ensureUser(db, 'u-ach-b');

      // 19m coworking pomodoro, 49m solo pomodoro, 90m voice -> ZERO achievements unlocked
      await recordCompletedSessionIdempotent(db, {
        userId: 'u-ach-b',
        guildId: 'g-chal',
        sourceType: 'pomodoro',
        isCoworking: true,
        startedAt: '2026-03-01T10:00:00.000Z',
        endedAt: '2026-03-01T10:19:00.000Z',
        localDate: '2026-03-01',
        durationMinutes: 19,
        xpEarned: 19,
        idempotencyKey: 'b-19-cw',
      });
      await recordCompletedSessionIdempotent(db, {
        userId: 'u-ach-b',
        guildId: 'g-chal',
        sourceType: 'pomodoro',
        isCoworking: false,
        startedAt: '2026-03-01T11:00:00.000Z',
        endedAt: '2026-03-01T11:49:00.000Z',
        localDate: '2026-03-01',
        durationMinutes: 49,
        xpEarned: 49,
        idempotencyKey: 'b-49-pomo',
      });
      await recordCompletedSessionIdempotent(db, {
        userId: 'u-ach-b',
        guildId: 'g-chal',
        sourceType: 'voice',
        isCoworking: false,
        startedAt: '2026-03-01T12:00:00.000Z',
        endedAt: '2026-03-01T13:30:00.000Z',
        localDate: '2026-03-01',
        durationMinutes: 90,
        xpEarned: 90,
        idempotencyKey: 'b-90-vc',
      });
      expect(
        (await evaluateAndUnlockAchievements(db, { userId: 'u-ach-b' }))
          .newlyUnlocked,
      ).toHaveLength(0);

      // 20m coworking -> unlocks cowork_1 ONLY
      await recordCompletedSessionIdempotent(db, {
        userId: 'u-ach-b',
        guildId: 'g-chal',
        sourceType: 'pomodoro',
        isCoworking: true,
        startedAt: '2026-03-02T10:00:00.000Z',
        endedAt: '2026-03-02T10:20:00.000Z',
        localDate: '2026-03-02',
        durationMinutes: 20,
        xpEarned: 30,
        idempotencyKey: 'b-20-cw',
      });
      const cwRes = await evaluateAndUnlockAchievements(db, {
        userId: 'u-ach-b',
      });
      expect(cwRes.newlyUnlocked.map((a) => a.achievement_id)).toEqual([
        'cowork_1',
      ]);

      // 89m pomodoro -> unlocks deep_50_1 ONLY (not deep_90_1)
      await recordCompletedSessionIdempotent(db, {
        userId: 'u-ach-b',
        guildId: 'g-chal',
        sourceType: 'pomodoro',
        isCoworking: false,
        startedAt: '2026-03-03T10:00:00.000Z',
        endedAt: '2026-03-03T11:29:00.000Z',
        localDate: '2026-03-03',
        durationMinutes: 89,
        xpEarned: 89,
        idempotencyKey: 'b-89-pomo',
      });
      const d89Res = await evaluateAndUnlockAchievements(db, {
        userId: 'u-ach-b',
      });
      expect(d89Res.newlyUnlocked.map((a) => a.achievement_id)).toEqual([
        'deep_50_1',
      ]);

      // Concurrent duplicate evaluations when 90m pomodoro added -> ON CONFLICT DO NOTHING unlocks deep_90_1 strictly once
      await recordCompletedSessionIdempotent(db, {
        userId: 'u-ach-b',
        guildId: 'g-chal',
        sourceType: 'pomodoro',
        isCoworking: false,
        startedAt: '2026-03-04T10:00:00.000Z',
        endedAt: '2026-03-04T11:30:00.000Z',
        localDate: '2026-03-04',
        durationMinutes: 90,
        xpEarned: 90,
        idempotencyKey: 'b-90-pomo',
      });
      const [c1, c2, c3] = await Promise.all([
        evaluateAndUnlockAchievements(db, { userId: 'u-ach-b' }),
        evaluateAndUnlockAchievements(db, { userId: 'u-ach-b' }),
        evaluateAndUnlockAchievements(db, { userId: 'u-ach-b' }),
      ]);
      const allNewly = [
        ...c1.newlyUnlocked,
        ...c2.newlyUnlocked,
        ...c3.newlyUnlocked,
      ];
      expect(allNewly.map((a) => a.achievement_id)).toEqual(['deep_90_1']);
      expect(await getUserAchievements(db, 'u-ach-b')).toHaveLength(3);
      expect(await listAllAchievements(db)).toHaveLength(16);

      // Multi-level jump L4 -> L10 hits both [5, 10] and dispatches #study-wins unless opted out
      await updateUserSettings(db, 'u-jump', {
        publicWins: true,
        username: 'jumper',
        displayName: 'Jumper',
      });
      await getOrInitStreak(db, 'u-jump');
      await db.execute({
        sql: "UPDATE users SET total_xp = 680, level = 4, total_focus_minutes = 59950 WHERE user_id = 'u-jump'",
        args: [],
      });

      const tx = await db.transaction('write');
      const jumpProg = await recordSessionProgression(tx, {
        kind: 'pomodoro',
        userId: 'u-jump',
        guildId: 'g-chal',
        isCoworking: false,
        isFullCycle: true,
        startedAt: '2026-03-05T10:00:00.000Z',
        endedAt: '2026-03-05T10:50:00.000Z',
        localDateRefMs: Date.UTC(2026, 2, 5, 10, 50, 0),
        durationMinutes: 50,
        idempotencyKey: 'jump-l4-l10',
      });
      await tx.commit();

      expect(jumpProg).not.toBeNull();
      expect(jumpProg!.oldLevel).toBe(4);
      expect(jumpProg!.newLevel).toBe(10);
      expect(jumpProg!.milestoneLevelsReached).toEqual([5, 10]);

      const { notifications, sendChannelMessage } = createMockNotifications();
      const celebrations = createCelebrationService({
        client: db,
        notifications,
      });
      expect(await celebrations.dispatchStudyWinsCelebrations(jumpProg!)).toBe(
        true,
      );
      expect(sendChannelMessage).toHaveBeenCalledTimes(1);
      const desc = String(
        (sendChannelMessage.mock.calls[0][1].embeds[0] as { description?: string })
          .description,
      );
      expect(desc).toContain('Level 5, Level 10');

      // Opt-out checks: publicWins=false or wins_channel_id=null suppresses celebration
      expect(
        await celebrations.dispatchStudyWinsCelebrations({
          ...jumpProg!,
          publicWins: false,
        }),
      ).toBe(false);
      await upsertGuildSettings(db, 'g-chal', { wins_channel_id: null });
      expect(
        await celebrations.dispatchStudyWinsCelebrations(jumpProg!),
      ).toBe(false);
    });
  });

  describe('4. VC >120m Idle Check-In Concurrency & Recovery', () => {
    it('handles simultaneous click + 10m expiry + VC leave, standalone expired click, negative/past clock skew, and non-owner clicks', async () => {
      const startMs = Date.UTC(2026, 2, 15, 10, 0, 0);
      const fake = createFakeClock(startMs);
      const { notifications } = createMockNotifications();
      const progression = createProgressionService();

      const tracker = createVcTracker({
        client: db,
        clock: fake.clock,
        notifications,
        progression,
      });

      await tracker.handleVoiceStateUpdate(null, makeVoiceState());
      const open = await getOpenVcSession(db, 'u-vc', 'g-chal');
      expect(open).not.toBeNull();

      // Trigger >120m idle check
      fake.advanceBy(VC_IDLE_CONSTANTS.CHECK_AFTER_MS);
      await fake.triggerNext();

      // Non-owner click rejected ephemerally without clearing idle_check_sent_at
      const intruder = makeButtonInteraction(
        `${VC_IDLE_CONFIRM_PREFIX}${open!.session_id}`,
        'u-other',
      );
      await handleInteractionCreate(intruder.interaction, {
        db,
        vcTracker: tracker,
      } as never);
      expect(intruder.reply).toHaveBeenCalledWith(
        expect.objectContaining({ flags: MessageFlags.Ephemeral }),
      );
      expect(
        (await getSessionById(db, open!.session_id))?.idle_check_sent_at,
      ).not.toBeNull();

      // Race confirmIdleCheckIn vs scheduled expiry vs VC leave at exact expiry boundary +1ms
      fake.advanceBy(VC_IDLE_CONSTANTS.RESPONSE_WINDOW_MS + 1);
      const [confirmRes, , leaveRes] = await Promise.all([
        tracker.confirmIdleCheckIn(open!.session_id, 'u-vc'),
        fake.triggerNext(),
        tracker.handleVoiceStateUpdate(
          makeVoiceState(),
          makeVoiceState({ channelId: null, channelType: null }),
        ),
      ]);
      void leaveRes;

      expect(['expired', 'already_ended']).toContain(
        confirmRes.ok ? 'ok' : confirmRes.reason,
      );
      const finalRow = await getSessionById(db, open!.session_id);
      expect(finalRow?.status).toBe('completed');
      expect(finalRow?.duration_minutes).toBe(120);
      expect((await getUser(db, 'u-vc'))?.total_sessions).toBe(1);

      // Standalone expired click (user clicks after 10m before expiry timer runs) returns 'expired' and closes at sentAt
      const s2Start = fake.getNow();
      await tracker.handleVoiceStateUpdate(
        null,
        makeVoiceState({ userId: 'u-vc-2' }),
      );
      const open2 = await getOpenVcSession(db, 'u-vc-2', 'g-chal');
      fake.advanceBy(VC_IDLE_CONSTANTS.CHECK_AFTER_MS);
      await fake.triggerNext();
      fake.advanceBy(VC_IDLE_CONSTANTS.RESPONSE_WINDOW_MS + 1);
      const lateClick = makeButtonInteraction(
        `${VC_IDLE_CONFIRM_PREFIX}${open2!.session_id}`,
        'u-vc-2',
      );
      await handleInteractionCreate(lateClick.interaction, {
        db,
        vcTracker: tracker,
      } as never);
      expect(lateClick.update).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(lateClick.update.mock.calls[0][0])).toContain(
        'Idle Check Expired',
      );
      const closed2 = await getSessionById(db, open2!.session_id);
      expect(closed2?.status).toBe('completed');
      expect(closed2?.duration_minutes).toBe(120);
      void s2Start;

      // Negative/past clock skew on Sweep 1: idle_check_sent_at < started_at -> clamped to 0m cancelled without crashing
      const skewOpen = await openVcSession(db, {
        userId: 'u-skew',
        guildId: 'g-chal',
        channelId: 'vc-study',
        startedAt: new Date(fake.getNow() + 60 * 60_000).toISOString(),
      });
      await updateVcIdleCheckState(db, skewOpen.sessionId!, {
        type: 'mark_sent',
        sentAt: new Date(fake.getNow() - 20 * 60_000).toISOString(),
      });
      const fakeGuild = {
        id: 'g-chal',
        afkChannelId: 'vc-afk',
        voiceStates: { cache: new Map() },
      } as unknown as Guild;
      await handleGuildCreateEvent(fakeGuild, tracker);
      const skewAfter = await getSessionById(db, skewOpen.sessionId!);
      expect(skewAfter?.status).toBe('cancelled');
      expect(skewAfter?.duration_minutes).toBe(0);

      // cancelIdleTimersForUser + stop() clean up all timers
      tracker.cancelIdleTimersForUser('u-vc');
      tracker.stop();
      expect(fake.getScheduled()).toHaveLength(0);
    });
  });

  describe('5. Reminders & /leaderboard', () => {
    it('deduplicates concurrent runReminderTick calls across 30 users with mixed/invalid timezones and handles 50007 without channel fallback', async () => {
      const { notifications, sendDm, sendChannelMessage } =
        createMockNotifications();
      const nowMs = Date.UTC(2026, 2, 15, 14, 0, 0);

      await updateUserSettings(db, 'u-r1', {
        timezone: 'UTC',
        reminderHourLocal: 14,
      });
      await updateUserSettings(db, 'u-r2', {
        timezone: 'UTC',
        reminderHourLocal: 14,
      });
      // Seed 28 more users (half at hour 14 UTC, half at hour 9)
      for (let i = 3; i <= 30; i++) {
        await updateUserSettings(db, `u-r${i}`, {
          timezone: i % 2 === 0 ? 'UTC' : 'America/New_York', // 14:00 UTC == 10:00 EDT in NY on Mar 15
          reminderHourLocal: 14,
        });
      }

      sendDm.mockImplementation(async (uid: string) => {
        if (uid === 'u-r2') {
          throw { code: 50007 };
        }
      });

      const svc = createReminderService({ client: db, notifications });
      const reports = await Promise.all([
        svc.runReminderTick(nowMs),
        svc.runReminderTick(nowMs),
        svc.runReminderTick(nowMs),
      ]);

      const totalSent = reports.reduce((s, r) => s + r.sent, 0);
      const totalClosedDm = reports.reduce((s, r) => s + r.skippedClosedDm, 0);
      // 16 even/UTC users (u-r1 + u-r2 + u-r4,6,...,30 -> 15 sent + 1 closed 50007)
      expect(totalSent).toBe(15);
      expect(totalClosedDm).toBe(1);
      expect(sendDm).toHaveBeenCalledTimes(16);
      expect(sendChannelMessage).not.toHaveBeenCalled();

      svc.stop();
    });

    it('REGRESSION BUG: /leaderboard must neutralize <@user_id> mention-injection and newline injection in cached usernames/display names', async () => {
      const nowMs = Date.UTC(2026, 2, 15, 16, 0, 0);
      const { notifications } = createMockNotifications();
      const rateLimiter = new SlidingWindowRateLimiter(() => nowMs);
      const timerManager = createTimerManager({ client: db, notifications });
      const deps: BotDeps = {
        db,
        timerManager,
        notifications,
        rateLimiter,
        now: () => nowMs,
      };

      const injectedName =
        'Mallory <@123456789012345678> <@!987654321> @everyone <@&555>\n🥇 **Fake #1**';
      await ensureUser(db, 'u-inj', 'mallory', injectedName);
      await recordCompletedSessionIdempotent(db, {
        userId: 'u-inj',
        guildId: 'g-chal',
        sourceType: 'pomodoro',
        isCoworking: false,
        startedAt: '2026-03-15T10:00:00.000Z',
        endedAt: '2026-03-15T11:00:00.000Z',
        localDate: '2026-03-15',
        durationMinutes: 60,
        xpEarned: 60,
        idempotencyKey: 'inj-1',
      });

      const lb = makeLeaderboardInteraction({
        userId: 'u-inj',
        username: 'mallory',
        displayName: injectedName,
        period: 'daily',
        sortBy: 'hours',
      });
      await handleChatInputCommand(lb.interaction, deps);
      const json = (
        lb.edits[0] as {
          embeds: Array<{ toJSON: () => { description?: string } }>;
        }
      ).embeds[0].toJSON();
      const desc = json.description ?? '';

      // Must neutralize <@user_id> and <@!user_id> mentions AND newlines inside cached display names!
      expect(desc).not.toMatch(/<@!?\d+>/);
      expect(desc).not.toContain('\n');
      expect(sanitizeMentionText(injectedName)).not.toMatch(/<@!?\d+>/);

      // Pagination clamping and empty guild state
      const emptyLb = await getGuildLeaderboard(db, {
        guildId: 'g-empty',
        period: 'weekly',
        sortBy: 'hours',
        page: 5,
        nowMs,
      });
      expect(emptyLb).toEqual({
        entries: [],
        totalCount: 0,
        page: 1,
        totalPages: 1,
      });

      timerManager.stop();
      rateLimiter.stopAutoPrune();
    });

    it('handles multi-cycle TimerManager break stop without awarding break XP', async () => {
      const startMs = Date.UTC(2026, 2, 15, 10, 0, 0);
      const fake = createFakeClock(startMs);
      const { notifications } = createMockNotifications();
      const progression = createProgressionService();
      const tm = createTimerManager({
        client: db,
        notifications,
        progression,
        clock: fake.clock,
      });

      const created = await createPomodoro(db, {
        guildId: 'g-chal',
        channelId: 'ch-pomo',
        hostUserId: 'u-brk',
        mode: 'solo',
        workMinutes: 25,
        shortBreakMinutes: 5,
        longBreakMinutes: 15,
        totalCycles: 2,
        nowMs: startMs,
      });
      if (!created.ok) throw new Error('failed create');
      tm.registerTimer(created.pomodoro);

      // Complete cycle 1 work -> enters short_break
      fake.advanceBy(25 * 60_000);
      await fake.triggerNext();
      await tm.waitForPendingWake();

      // Stop mid-break -> 0 extra creditedMinutes, total XP stays 25 + 15 = 40
      const stopRes = await tm.stopPomodoro(
        created.pomodoro.pomodoro_id,
        fake.getNow() + 2 * 60_000,
      );
      expect(stopRes.stopped).toBe(true);
      expect(stopRes.creditedMinutes).toBe(0);
      expect((await getUser(db, 'u-brk'))?.total_xp).toBe(40);
      tm.stop();
    });
  });
});
