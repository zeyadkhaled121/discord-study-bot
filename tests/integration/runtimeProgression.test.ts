import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Client } from '@libsql/client';
import { createDbClient, initSchema } from '../../src/db/client.js';
import { getUserAchievements } from '../../src/db/repositories/achievementRepo.js';
import { upsertGuildSettings } from '../../src/db/repositories/guildRepo.js';
import {
  createPomodoro,
  joinGroupPomodoro,
} from '../../src/db/repositories/pomodoroRepo.js';
import { openVcSession } from '../../src/db/repositories/sessionRepo.js';
import { getOrInitStreak } from '../../src/db/repositories/streakRepo.js';
import {
  getUser,
  updateUserSettings,
} from '../../src/db/repositories/userRepo.js';
import { createCelebrationService } from '../../src/services/celebrationService.js';
import {
  createNotificationService,
  type DiscordRestAdapter,
} from '../../src/services/notificationService.js';
import { createNudgeService } from '../../src/services/nudgeService.js';
import { createProgressionService } from '../../src/services/progressionService.js';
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
    advanceBy: (ms: number) => {
      nowMs += ms;
    },
    setNow: (ms: number) => {
      nowMs = ms;
    },
    triggerNext: () => {
      const next = scheduled.shift();
      if (next) {
        next.fn();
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
  };
}

function makeVoiceState(overrides: Partial<VcVoiceState> = {}): VcVoiceState {
  return {
    guildId: 'g-rt',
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

describe('Runtime progression integration (TimerManager & VcTracker)', () => {
  let client: Client;

  beforeEach(async () => {
    client = createDbClient(':memory:');
    await initSchema(client);
    await upsertGuildSettings(client, 'g-rt', {
      pomodoro_channel_id: 'ch-pomo',
      wins_channel_id: 'ch-wins',
      study_vc_channel_ids: ['vc-study'],
      allow_vc_tracking: 1,
      pause_on_deafen: 1,
    });
  });

  afterEach(() => {
    client.close();
  });

  it('awards Solo Pomodoro Phase 2 XP, streak, badges, private completion notice, and #study-wins on natural completion', async () => {
    const startMs = Date.UTC(2026, 2, 15, 10, 0, 0);
    const fake = createFakeClock(startMs);
    const { notifications, sendDm, sendChannelMessage } =
      createMockNotifications();
    const progression = createProgressionService();
    const celebrations = createCelebrationService({ client, notifications });
    const nudges = createNudgeService();

    await updateUserSettings(client, 'u-solo', {
      notificationMode: 'dm',
      dailyGoalMinutes: 50,
      publicWins: true,
      username: 'solo',
      displayName: 'Solo Scholar',
    });

    const tm = createTimerManager({
      client,
      notifications,
      progression,
      celebrations,
      nudges,
      clock: fake.clock,
    });

    const created = await createPomodoro(client, {
      guildId: 'g-rt',
      channelId: 'ch-pomo',
      hostUserId: 'u-solo',
      mode: 'solo',
      workMinutes: 50,
      shortBreakMinutes: 10,
      longBreakMinutes: 20,
      totalCycles: 1,
      nowMs: startMs,
    });
    if (!created.ok) throw new Error('failed solo create');

    tm.registerTimer(created.pomodoro);
    fake.advanceBy(50 * 60_000);
    fake.triggerNext();
    await tm.waitForPendingWake();

    // Session XP: 50 + 15 cycle bonus = 65; unlocks deep_50_1 (+30) => total 95 XP (level 1)
    const user = await getUser(client, 'u-solo');
    expect(user?.total_xp).toBe(95);
    expect(user?.level).toBe(1);
    expect(user?.total_focus_minutes).toBe(50);

    const streak = await getOrInitStreak(client, 'u-solo');
    expect(streak.current_streak).toBe(1);

    const badges = await getUserAchievements(client, 'u-solo');
    expect(badges.map((b) => b.achievement_id)).toEqual(['deep_50_1']);

    // Solo completion DM includes XP, achievement unlock, and daily goal end nudge in a single DM
    expect(sendDm).toHaveBeenCalledTimes(1);
    const dmContent = String(sendDm.mock.calls[0][1].content);
    expect(dmContent).toContain('+65 XP');
    expect(dmContent).toContain('Locked In');
    expect(dmContent).toContain('Daily study goal of 50m reached');

    // #study-wins celebration sent after commit
    const winsCall = sendChannelMessage.mock.calls.find(
      (c) => c[0] === 'ch-wins',
    );
    expect(winsCall).toBeDefined();

    tm.stop();
  });

  it('delivers Group Pomodoro unlock notices & per-user end nudges privately without cluttering lobby or notifying silent users', async () => {
    const startMs = Date.UTC(2026, 2, 15, 10, 0, 0);
    const fake = createFakeClock(startMs);
    const { notifications, sendDm, sendChannelMessage } =
      createMockNotifications();
    const progression = createProgressionService();
    const celebrations = createCelebrationService({ client, notifications });
    const nudges = createNudgeService();

    await updateUserSettings(client, 'u-host', {
      notificationMode: 'dm',
      dailyGoalMinutes: 50,
      publicWins: true,
      username: 'host',
      displayName: 'Group Host',
    });
    await updateUserSettings(client, 'u-silent', {
      notificationMode: 'silent',
      dailyGoalMinutes: 50,
      publicWins: false,
      username: 'quiet',
      displayName: 'Quiet Peer',
    });

    const tm = createTimerManager({
      client,
      notifications,
      progression,
      celebrations,
      nudges,
      clock: fake.clock,
    });

    const grp = await createPomodoro(client, {
      guildId: 'g-rt',
      channelId: 'ch-pomo',
      hostUserId: 'u-host',
      mode: 'group',
      workMinutes: 50,
      shortBreakMinutes: 10,
      longBreakMinutes: 20,
      totalCycles: 1,
      nowMs: startMs,
    });
    if (!grp.ok) throw new Error('failed group create');

    const joined = await joinGroupPomodoro(
      client,
      grp.pomodoro.pomodoro_id,
      'u-silent',
    );
    if (!joined.ok) throw new Error('failed join');

    tm.registerTimer(joined.pomodoro);
    fake.advanceBy(50 * 60_000);
    fake.triggerNext();
    await tm.waitForPendingWake();

    // Both earn 50 + 15 cycle + 10 coworking = 75 session XP + cowork_1 (25) + deep_50_1 (30) = 130 total XP -> Level 2!
    const host = await getUser(client, 'u-host');
    const silent = await getUser(client, 'u-silent');
    expect(host?.total_xp).toBe(130);
    expect(host?.level).toBe(2);
    expect(silent?.total_xp).toBe(130);
    expect(silent?.level).toBe(2);

    // Public lobby message in ch-pomo stays clean (no private unlock lines / end nudges)
    const lobbyCall = sendChannelMessage.mock.calls.find(
      (c) => c[0] === 'ch-pomo',
    );
    expect(lobbyCall).toBeDefined();
    const lobbyText = String(lobbyCall![1].content);
    expect(lobbyText).toContain('Pomodoro complete');
    expect(lobbyText).not.toContain('Achievement Unlocked');
    expect(lobbyText).not.toContain('Daily study goal');

    // Host receives private DM with level-up, unlocks, and goal nudge; silent user receives NO DM or channel fallback
    expect(sendDm).toHaveBeenCalledTimes(1);
    expect(sendDm.mock.calls[0][0]).toBe('u-host');
    const hostDm = String(sendDm.mock.calls[0][1].content);
    expect(hostDm).toContain('Level 2');
    expect(hostDm).toContain('Study Buddy');
    expect(hostDm).toContain('Locked In');
    expect(hostDm).toContain('Daily study goal of 50m reached');

    // #study-wins fires only for u-host (publicWins=true), not u-silent (publicWins=false)
    const winsCalls = sendChannelMessage.mock.calls.filter(
      (c) => c[0] === 'ch-wins',
    );
    expect(winsCalls).toHaveLength(1);
    expect(String(winsCalls[0][1].content)).toContain('<@u-host>');

    tm.stop();
  });

  it('credits partial stopPomodoro without +15 cycle bonus and returns progression summary', async () => {
    const startMs = Date.UTC(2026, 2, 15, 10, 0, 0);
    const fake = createFakeClock(startMs);
    const { notifications, sendChannelMessage } = createMockNotifications();
    const progression = createProgressionService();
    const celebrations = createCelebrationService({ client, notifications });

    await updateUserSettings(client, 'u-stop-h', {
      publicWins: true,
      username: 'stophost',
      displayName: 'Stop Host',
    });

    const tm = createTimerManager({
      client,
      notifications,
      progression,
      celebrations,
      clock: fake.clock,
    });

    const grp = await createPomodoro(client, {
      guildId: 'g-rt',
      channelId: 'ch-pomo',
      hostUserId: 'u-stop-h',
      mode: 'group',
      workMinutes: 50,
      shortBreakMinutes: 10,
      longBreakMinutes: 20,
      totalCycles: 1,
      nowMs: startMs,
    });
    if (!grp.ok) throw new Error('failed create');
    await joinGroupPomodoro(client, grp.pomodoro.pomodoro_id, 'u-stop-p');

    // Stop after 25m elapsed: awards 25 base + 10 coworking = 35 session XP, NO +15 cycle bonus, unlocks cowork_1 (+25)
    const stopped = await tm.stopPomodoro(
      grp.pomodoro.pomodoro_id,
      startMs + 25 * 60_000,
    );
    expect(stopped.stopped).toBe(true);
    expect(stopped.creditedMinutes).toBe(25);
    expect(stopped.progressions).toHaveLength(2);
    expect(stopped.progressions![0]).toMatchObject({
      xpEarned: 35,
      baseXp: 25,
      cycleBonus: 0,
      coworkingBonus: 10,
      achievementBonusXp: 25,
      totalXpAfter: 60,
    });

    // #study-wins dispatched for unlocked cowork_1 badge
    const winsCalls = sendChannelMessage.mock.calls.filter(
      (c) => c[0] === 'ch-wins',
    );
    expect(winsCalls).toHaveLength(2);

    tm.stop();
  });

  it('awards Phase 2 progression on valid VcTracker close and excludes recovered_stale from XP and streaks', async () => {
    let nowMs = Date.UTC(2026, 2, 15, 10, 0, 0);
    const { notifications, sendDm } = createMockNotifications();
    const progression = createProgressionService();
    const celebrations = createCelebrationService({ client, notifications });
    const nudges = createNudgeService();

    await updateUserSettings(client, 'u-vc', {
      notificationMode: 'dm',
      dailyGoalMinutes: 30,
      publicWins: true,
      username: 'vcuser',
      displayName: 'VC User',
    });

    const tracker = createVcTracker({
      client,
      now: () => nowMs,
      notifications,
      progression,
      celebrations,
      nudges,
    });

    // Valid 30m VC session
    await tracker.handleVoiceStateUpdate(null, makeVoiceState());
    nowMs += 30 * 60_000;
    await tracker.handleVoiceStateUpdate(
      makeVoiceState(),
      makeVoiceState({ channelId: null, channelType: null }),
    );

    const vcUser = await getUser(client, 'u-vc');
    expect(vcUser?.total_focus_minutes).toBe(30);
    expect(vcUser?.total_xp).toBe(30);
    expect((await getOrInitStreak(client, 'u-vc')).current_streak).toBe(1);
    expect(sendDm).toHaveBeenCalledTimes(1);
    expect(String(sendDm.mock.calls[0][1].content)).toContain(
      'Daily study goal of 30m reached',
    );

    // Stale VC session (>15m absent on reconcileGuildOnCreate) -> recovered_stale capped at 30m, 0 XP, no streak increment
    await openVcSession(client, {
      userId: 'u-stale-vc',
      guildId: 'g-rt',
      channelId: 'vc-study',
      startedAt: new Date(nowMs - 90 * 60_000).toISOString(),
    });

    const reconcile = await tracker.reconcileGuildOnCreate('g-rt', []);
    expect(reconcile.closed).toBe(1);

    const staleUser = await getUser(client, 'u-stale-vc');
    expect(staleUser?.total_focus_minutes).toBe(30);
    expect(staleUser?.total_xp).toBe(0);
    const staleStreak = await getOrInitStreak(client, 'u-stale-vc');
    expect(staleStreak.current_streak).toBe(0);
    expect(staleStreak.last_study_date).toBeNull();

    tracker.stop();
  });
});
