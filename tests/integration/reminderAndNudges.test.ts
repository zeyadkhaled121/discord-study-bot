import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Client } from '@libsql/client';
import { computeLocalDate } from '../../src/config/constants.js';
import { createDbClient, initSchema } from '../../src/db/client.js';
import { ensureGuildSettings } from '../../src/db/repositories/guildRepo.js';
import {
  createPomodoro,
  joinGroupPomodoro,
} from '../../src/db/repositories/pomodoroRepo.js';
import {
  openVcSession,
  recordCompletedSessionIdempotent,
} from '../../src/db/repositories/sessionRepo.js';
import type { StreakRow } from '../../src/db/repositories/types.js';
import {
  getUser,
  updateUserReminderHour,
  updateUserSettings,
} from '../../src/db/repositories/userRepo.js';
import {
  createNotificationService,
  type DiscordRestAdapter,
} from '../../src/services/notificationService.js';
import { createNudgeService } from '../../src/services/nudgeService.js';
import { createReminderService } from '../../src/services/reminderService.js';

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
  };
}

describe('ReminderService & NudgeService integration', () => {
  let client: Client;

  beforeEach(async () => {
    client = createDbClient(':memory:');
    await initSchema(client);
    await ensureGuildSettings(client, 'g-rem');
  });

  afterEach(() => {
    client.close();
  });

  it('matches local-hour across timezones/DST, skips studied/active users, deduplicates across restarts, and skips 50007 without channel fallback', async () => {
    const { notifications, sendDm, sendChannelMessage } =
      createMockNotifications();

    // 2026-06-15 13:00:00 UTC == 09:00 EDT in America/New_York, 22:00 JST in Asia/Tokyo
    const summerUtcMs = Date.UTC(2026, 5, 15, 13, 0, 0);

    // u-ny: reminder at 09:00 EDT (matches!)
    await updateUserSettings(client, 'u-ny', {
      timezone: 'America/New_York',
      dailyGoalMinutes: 60,
      reminderHourLocal: 9,
    });

    // u-tokyo: reminder at 09:00 JST (it is 22:00 JST -> skip hour)
    await updateUserSettings(client, 'u-tokyo', {
      timezone: 'Asia/Tokyo',
      reminderHourLocal: 9,
    });

    // u-studied-late: studied at 01:30 EDT on 2026-06-15 (05:30 UTC -> localDate = 2026-06-14 due to 02:00 grace)
    // At 09:00 EDT on 2026-06-15 (localDate = 2026-06-15), they have NOT studied on 2026-06-15 yet -> reminded!
    await updateUserSettings(client, 'u-studied-late', {
      timezone: 'America/New_York',
      reminderHourLocal: 9,
    });
    const lateNightMs = Date.UTC(2026, 5, 15, 5, 30, 0);
    await recordCompletedSessionIdempotent(client, {
      userId: 'u-studied-late',
      guildId: 'g-rem',
      sourceType: 'pomodoro',
      isCoworking: false,
      startedAt: new Date(lateNightMs - 25 * 60_000).toISOString(),
      endedAt: new Date(lateNightMs).toISOString(),
      localDate: computeLocalDate(lateNightMs, 'America/New_York'), // '2026-06-14'
      durationMinutes: 25,
      xpEarned: 25,
      idempotencyKey: 'rem-late',
    });

    // u-studied-today: studied at 02:30 EDT on 2026-06-15 (06:30 UTC -> localDate = 2026-06-15) -> skipped!
    await updateUserSettings(client, 'u-studied-today', {
      timezone: 'America/New_York',
      reminderHourLocal: 9,
    });
    const morningMs = Date.UTC(2026, 5, 15, 6, 30, 0);
    await recordCompletedSessionIdempotent(client, {
      userId: 'u-studied-today',
      guildId: 'g-rem',
      sourceType: 'pomodoro',
      isCoworking: false,
      startedAt: new Date(morningMs - 25 * 60_000).toISOString(),
      endedAt: new Date(morningMs).toISOString(),
      localDate: computeLocalDate(morningMs, 'America/New_York'), // '2026-06-15'
      durationMinutes: 25,
      xpEarned: 25,
      idempotencyKey: 'rem-morning',
    });

    // u-active-pomo: currently in a running group pomodoro as participant -> skipped!
    await updateUserSettings(client, 'u-pomo-host', {
      timezone: 'UTC',
    });
    await updateUserSettings(client, 'u-active-pomo', {
      timezone: 'America/New_York',
      reminderHourLocal: 9,
    });
    const grp = await createPomodoro(client, {
      guildId: 'g-rem',
      channelId: 'ch-1',
      hostUserId: 'u-pomo-host',
      mode: 'group',
      workMinutes: 25,
      shortBreakMinutes: 5,
      longBreakMinutes: 15,
      totalCycles: 1,
      nowMs: summerUtcMs - 10 * 60_000,
    });
    if (!grp.ok) throw new Error('failed grp');
    await joinGroupPomodoro(client, grp.pomodoro.pomodoro_id, 'u-active-pomo');

    // u-open-vc: currently in an open VC session -> skipped!
    await updateUserSettings(client, 'u-open-vc', {
      timezone: 'America/New_York',
      reminderHourLocal: 9,
    });
    await openVcSession(client, {
      userId: 'u-open-vc',
      guildId: 'g-rem',
      channelId: 'vc-1',
      startedAt: new Date(summerUtcMs - 5 * 60_000).toISOString(),
    });

    // u-closed-dm: DM returns 50007 -> counted as skippedClosedDm, NO channel fallback, last_reminder_date claimed
    await updateUserSettings(client, 'u-closed-dm', {
      timezone: 'America/New_York',
      reminderHourLocal: 9,
    });
    sendDm.mockImplementation(async (uid: string) => {
      if (uid === 'u-closed-dm') {
        throw { code: 50007 };
      }
    });

    const reminderService = createReminderService({
      client,
      notifications,
    });

    const report1 = await reminderService.runReminderTick(summerUtcMs);
    expect(report1).toEqual({
      evaluated: 7,
      sent: 2, // u-ny + u-studied-late
      skippedHour: 1, // u-tokyo
      skippedAlreadyReminded: 0,
      skippedStudiedOrActive: 3, // u-studied-today, u-active-pomo, u-open-vc
      skippedClosedDm: 1, // u-closed-dm
      failed: 0,
    });

    expect(sendChannelMessage).not.toHaveBeenCalled();
    expect(sendDm.mock.calls.map((c) => c[0]).sort()).toEqual([
      'u-closed-dm',
      'u-ny',
      'u-studied-late',
    ]);
    expect((await getUser(client, 'u-ny'))?.last_reminder_date).toBe(
      '2026-06-15',
    );

    // Simulate process restart: new ReminderService instance in the same hour -> zero duplicate DMs!
    sendDm.mockClear();
    const restartedService = createReminderService({
      client,
      notifications,
    });
    const report2 = await restartedService.runReminderTick(
      summerUtcMs + 15 * 60_000,
    );
    expect(report2.sent).toBe(0);
    expect(report2.skippedAlreadyReminded).toBe(3); // u-ny, u-studied-late, u-closed-dm
    expect(sendDm).not.toHaveBeenCalled();

    // Winter EST DST shift check:
    // 2026-12-15 13:00:00 UTC is 08:00 EST (does NOT trigger 09:00 reminder)
    await updateUserReminderHour(client, 'u-closed-dm', null);
    const winterTooEarlyMs = Date.UTC(2026, 11, 15, 13, 0, 0);
    const reportWinterEarly =
      await restartedService.runReminderTick(winterTooEarlyMs);
    expect(reportWinterEarly.sent).toBe(0);

    // 2026-12-15 14:00:00 UTC == 09:00 EST in America/New_York -> u-ny, u-studied-late, u-studied-today all receive reminders
    const winterUtcMs = Date.UTC(2026, 11, 15, 14, 0, 0);
    const reportWinter = await restartedService.runReminderTick(winterUtcMs);
    expect(reportWinter.sent).toBe(3);

    reminderService.stop();
    restartedService.stop();
  });

  it('produces contextual start, end, and comeback nudges and respects previewStreakRollover', () => {
    const nudges = createNudgeService();

    // Stale broken streak (stored current_streak=5, last_study_date='2026-03-01', freeze_tokens=1, today='2026-03-04')
    // Missed 2 days (02, 03) > 1 freeze -> previewStreakRollover resets effective streak to 0 and surfaces comeback nudge!
    const staleStreakRow: StreakRow = {
      user_id: 'u-nudge',
      current_streak: 5,
      longest_streak: 5,
      last_study_date: '2026-03-01',
      freeze_tokens: 1,
      last_freeze_used_date: null,
      updated_at: '2026-03-01T10:00:00.000Z',
    };

    expect(
      nudges.getStartNudge({
        streak: staleStreakRow,
        todayLocalDate: '2026-03-04',
        todayMinutes: 0,
      }),
    ).toContain('Welcome back');

    expect(
      nudges.getStatsComebackLine({
        streak: staleStreakRow,
        todayLocalDate: '2026-03-04',
      }),
    ).toContain('Welcome back');

    // Active streak preserved by freeze (missed 1 day with 1 token) -> emits streak extension nudge
    expect(
      nudges.getStartNudge({
        streak: staleStreakRow,
        todayLocalDate: '2026-03-03',
        todayMinutes: 10,
      }),
    ).toContain('15m more today to extend your 5-day streak');

    // Already >=25m today -> null start nudge
    expect(
      nudges.getStartNudge({
        streak: staleStreakRow,
        todayLocalDate: '2026-03-03',
        todayMinutes: 25,
      }),
    ).toBeNull();

    // End nudges priority order
    expect(
      nudges.getEndNudge({
        todayMinutesBefore: 590,
        todayMinutesAfter: 615,
        dailyGoalMinutes: 60,
        currentStreak: 3,
      }),
    ).toContain('>600m soft cap');

    expect(
      nudges.getEndNudge({
        todayMinutesBefore: 350,
        todayMinutesAfter: 380,
        dailyGoalMinutes: 60,
        currentStreak: 3,
      }),
    ).toContain('50% XP tier');

    expect(
      nudges.getEndNudge({
        todayMinutesBefore: 40,
        todayMinutesAfter: 65,
        dailyGoalMinutes: 60,
        currentStreak: 3,
      }),
    ).toContain('Daily study goal of 60m reached');

    expect(
      nudges.getEndNudge({
        todayMinutesBefore: 0,
        todayMinutesAfter: 15,
        dailyGoalMinutes: 60,
        currentStreak: 4,
      }),
    ).toContain('10m left today to keep your 4-day streak');

    expect(
      nudges.getEndNudge({
        todayMinutesBefore: 25,
        todayMinutesAfter: 50,
        dailyGoalMinutes: 60,
        currentStreak: 4,
      }),
    ).toBeNull();
  });
});
