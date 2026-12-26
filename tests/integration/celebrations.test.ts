import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Client } from '@libsql/client';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { createDbClient, initSchema } from '../../src/db/client.js';
import { upsertGuildSettings } from '../../src/db/repositories/guildRepo.js';
import { updateUserSettings } from '../../src/db/repositories/userRepo.js';
import { createCelebrationService } from '../../src/services/celebrationService.js';
import {
  createNotificationService,
  type DiscordRestAdapter,
} from '../../src/services/notificationService.js';
import type { ProgressionResult } from '../../src/services/progressionService.js';

function makeProgression(
  overrides: Partial<ProgressionResult> = {},
): ProgressionResult {
  return {
    userId: 'u-cel',
    guildId: 'g-cel',
    sessionId: 1,
    durationMinutes: 50,
    xpEarned: 65,
    baseXp: 50,
    cycleBonus: 15,
    coworkingBonus: 0,
    achievementBonusXp: 0,
    hitRestSoftCap: false,
    oldLevel: 1,
    newLevel: 2,
    totalXpAfter: 130,
    milestoneLevelsReached: [],
    streakResult: {
      streak: {
        user_id: 'u-cel',
        current_streak: 1,
        longest_streak: 1,
        last_study_date: '2026-03-15',
        freeze_tokens: 1,
        last_freeze_used_date: null,
        updated_at: '2026-03-15T10:00:00.000Z',
      },
      streakIncremented: true,
      previousStreak: 0,
      newStreak: 1,
      earnedFreeze: false,
      freezesUsedOnRollover: 0,
      streakBrokenOnRollover: false,
      milestoneStreakHit: null,
    },
    newlyUnlockedAchievements: [],
    todayMinutesBefore: 0,
    todayMinutesAfter: 50,
    dailyGoalMinutes: 60,
    notificationMode: 'dm',
    publicWins: true,
    ...overrides,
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
  };
}

describe('CelebrationService & NotificationService Phase 2 integration', () => {
  let client: Client;

  beforeEach(async () => {
    client = createDbClient(':memory:');
    await initSchema(client);
    await upsertGuildSettings(client, 'g-cel', {
      wins_channel_id: 'ch-wins',
    });
  });

  afterEach(() => {
    client.close();
  });

  it('requires wins_channel_id and public_wins=1, and skips non-milestone progressions', async () => {
    const { notifications, sendChannelMessage } = createMockNotifications();
    const celebrations = createCelebrationService({ client, notifications });

    await updateUserSettings(client, 'u-cel', {
      username: 'celuser',
      displayName: 'Cel User',
      publicWins: true,
    });

    // 1. Non-milestone level (1 -> 2), non-milestone streak (1), 0 badges -> skipped
    expect(
      await celebrations.dispatchStudyWinsCelebrations(makeProgression()),
    ).toBe(false);
    expect(sendChannelMessage).not.toHaveBeenCalled();

    // 2. publicWins = false even with Level 5 milestone -> skipped
    expect(
      await celebrations.dispatchStudyWinsCelebrations(
        makeProgression({
          publicWins: false,
          oldLevel: 4,
          newLevel: 5,
          milestoneLevelsReached: [5],
        }),
      ),
    ).toBe(false);
    expect(sendChannelMessage).not.toHaveBeenCalled();

    // 3. Missing wins_channel_id -> skipped
    await upsertGuildSettings(client, 'g-no-wins', { wins_channel_id: null });
    expect(
      await celebrations.dispatchStudyWinsCelebrations(
        makeProgression({
          guildId: 'g-no-wins',
          oldLevel: 4,
          newLevel: 5,
          milestoneLevelsReached: [5],
        }),
      ),
    ).toBe(false);
    expect(sendChannelMessage).not.toHaveBeenCalled();
  });

  it('posts sanitized #study-wins celebrations for 5x levels, 7/30/100 streaks, and badge unlocks with safe allowed_mentions', async () => {
    const { notifications, sendChannelMessage } = createMockNotifications();
    const celebrations = createCelebrationService({ client, notifications });

    await updateUserSettings(client, 'u-cel', {
      username: 'badname',
      displayName: 'Study @everyone @here <@&999>',
      publicWins: true,
    });

    const sent = await celebrations.dispatchStudyWinsCelebrations(
      makeProgression({
        oldLevel: 4,
        newLevel: 5,
        totalXpAfter: 750,
        milestoneLevelsReached: [5],
        streakResult: {
          streak: {
            user_id: 'u-cel',
            current_streak: 7,
            longest_streak: 7,
            last_study_date: '2026-03-15',
            freeze_tokens: 2,
            last_freeze_used_date: null,
            updated_at: '2026-03-15T10:00:00.000Z',
          },
          streakIncremented: true,
          previousStreak: 6,
          newStreak: 7,
          earnedFreeze: true,
          freezesUsedOnRollover: 0,
          streakBrokenOnRollover: false,
          milestoneStreakHit: 7,
        },
        newlyUnlockedAchievements: [
          {
            achievement_id: 'streak_7',
            name: 'Habit Builder',
            description: 'Maintain a 7-day study streak',
            category: 'consistency',
            threshold_value: 7,
            xp_reward: 75,
            badge_emoji: '🔥',
            is_active: 1,
            unlocked_at: '2026-03-15T10:00:00.000Z',
            progress_value: 7,
          },
        ],
      }),
    );

    expect(sent).toBe(true);
    expect(sendChannelMessage).toHaveBeenCalledTimes(1);
    const [channelId, payload] = sendChannelMessage.mock.calls[0];
    expect(channelId).toBe('ch-wins');
    expect(payload.allowed_mentions).toEqual({
      parse: [],
      users: ['u-cel'],
    });
    expect(payload.content).toBe('🎉 <@u-cel>');

    const embedJson = payload.embeds[0] as {
      title?: string;
      description?: string;
      footer?: { text?: string };
    };
    expect(embedJson.title).not.toContain('@everyone');
    expect(embedJson.title).not.toContain('@here');
    expect(embedJson.title).not.toContain('<@&999>');
    expect(embedJson.title).toContain('@\u200beveryone');
    expect(embedJson.description).toContain('Level 5');
    expect(embedJson.description).toContain('7-day');
    expect(embedJson.description).toContain('Habit Builder');
    expect(embedJson.footer?.text).toContain('Level 5');

    // Also verifies 30-day and 100-day streaks trigger
    for (const streakDay of [30, 100] as const) {
      const ok = await celebrations.dispatchStudyWinsCelebrations(
        makeProgression({
          streakResult: {
            ...makeProgression().streakResult,
            newStreak: streakDay,
            milestoneStreakHit: streakDay,
          },
        }),
      );
      expect(ok).toBe(true);
    }
    expect(sendChannelMessage).toHaveBeenCalledTimes(3);
  });

  it('forwards serialized components in NotificationService and handles public sendDm 50007 without channel fallback', async () => {
    const { notifications, sendDm, sendChannelMessage } =
      createMockNotifications();

    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId('vc:idle_confirm:42')
        .setLabel("I'm still studying!")
        .setStyle(ButtonStyle.Success),
    );

    // 1. notifyUserWithFallback mode='dm' forwards serialized components
    const dmRes = await notifications.notifyUserWithFallback({
      userId: 'u-1',
      mode: 'dm',
      fallbackChannelId: 'ch-fb',
      content: 'Idle check',
      components: [row],
    });
    expect(dmRes).toEqual({ deliveredVia: 'dm' });
    expect(sendDm.mock.calls[0][1].components).toHaveLength(1);
    expect(JSON.stringify(sendDm.mock.calls[0][1].components)).toContain(
      'vc:idle_confirm:42',
    );

    // 2. notifyUserWithFallback mode='dm' with 50007 forwards components to fallbackChannelId
    sendDm.mockRejectedValueOnce({ rawError: { code: 50007 } });
    const fbRes = await notifications.notifyUserWithFallback({
      userId: 'u-2',
      mode: 'dm',
      fallbackChannelId: 'ch-fb',
      content: 'Idle check',
      components: [row],
    });
    expect(fbRes).toEqual({ deliveredVia: 'channel_fallback' });
    expect(sendChannelMessage).toHaveBeenCalledTimes(1);
    expect(sendChannelMessage.mock.calls[0][0]).toBe('ch-fb');
    expect(
      JSON.stringify(sendChannelMessage.mock.calls[0][1].components),
    ).toContain('vc:idle_confirm:42');

    // 3. notifyUserWithFallback mode='channel' forwards components directly
    const chRes = await notifications.notifyUserWithFallback({
      userId: 'u-3',
      mode: 'channel',
      fallbackChannelId: 'ch-direct',
      content: 'Idle check',
      components: [row],
    });
    expect(chRes).toEqual({ deliveredVia: 'channel' });
    expect(sendChannelMessage).toHaveBeenCalledTimes(2);
    expect(sendChannelMessage.mock.calls[1][0]).toBe('ch-direct');

    // 4. public sendDm handles 50007 silently without channel fallback, and catches non-50007 errors
    sendDm.mockClear();
    sendChannelMessage.mockClear();
    sendDm.mockResolvedValueOnce(undefined);
    expect(
      await notifications.sendDm('u-ok', { content: 'Reminder' }),
    ).toEqual({ sent: true, closedDm: false });

    sendDm.mockRejectedValueOnce({ code: 50007 });
    expect(
      await notifications.sendDm('u-closed', { content: 'Reminder' }),
    ).toEqual({ sent: false, closedDm: true });
    expect(sendChannelMessage).not.toHaveBeenCalled();

    sendDm.mockRejectedValueOnce(new Error('network error'));
    expect(
      await notifications.sendDm('u-err', { content: 'Reminder' }),
    ).toEqual({ sent: false, closedDm: false });
    expect(sendChannelMessage).not.toHaveBeenCalled();
  });
});
