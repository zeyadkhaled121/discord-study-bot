import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Client } from '@libsql/client';
import {
  MessageFlags,
  type ButtonInteraction,
  type Guild,
} from 'discord.js';
import { VC_IDLE_CONSTANTS } from '../../src/config/constants.js';
import { createDbClient, initSchema } from '../../src/db/client.js';
import { upsertGuildSettings } from '../../src/db/repositories/guildRepo.js';
import {
  getOpenVcSession,
  getSessionById,
  openVcSession,
  updateVcIdleCheckState,
} from '../../src/db/repositories/sessionRepo.js';
import { getOrInitStreak } from '../../src/db/repositories/streakRepo.js';
import {
  getUser,
  updateUserSettings,
} from '../../src/db/repositories/userRepo.js';
import { VC_IDLE_CONFIRM_PREFIX } from '../../src/discord/components/vcIdleComponents.js';
import { handleInteractionCreate } from '../../src/discord/events/interactionCreate.js';
import { handleGuildCreateEvent } from '../../src/discord/events/ready.js';
import {
  createNotificationService,
  type DiscordRestAdapter,
} from '../../src/services/notificationService.js';
import { createProgressionService } from '../../src/services/progressionService.js';
import type { TimerClock } from '../../src/services/timerManager.js';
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
  };
}

function makeVoiceState(overrides: Partial<VcVoiceState> = {}): VcVoiceState {
  return {
    guildId: 'g-idle',
    userId: 'u-idle',
    username: 'idleuser',
    displayName: 'Idle User',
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
  const followUp = vi.fn().mockResolvedValue(undefined);
  const editReply = vi.fn().mockResolvedValue(undefined);
  const interaction = {
    id: 'int-1',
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
    followUp,
    editReply,
  } as unknown as ButtonInteraction;
  return { interaction, reply, update };
}

describe('VC >120m anti-AFK idle check-in integration', () => {
  let client: Client;

  beforeEach(async () => {
    client = createDbClient(':memory:');
    await initSchema(client);
    await upsertGuildSettings(client, 'g-idle', {
      pomodoro_channel_id: 'ch-pomo-fallback',
      study_vc_channel_ids: ['vc-study'],
      allow_vc_tracking: 1,
      pause_on_deafen: 1,
    });
  });

  afterEach(() => {
    client.close();
  });

  it('triggers >120m check-in with button, maps silent->dm for anti-AFK, uses channel fallback, confirms within 10m, and rejects other users ephemerally', async () => {
    const startMs = Date.UTC(2026, 2, 15, 10, 0, 0);
    const fake = createFakeClock(startMs);
    const { notifications, sendDm, sendChannelMessage } =
      createMockNotifications();
    const progression = createProgressionService();

    // User has notification_mode='silent' AND closed DM -> anti-AFK maps silent -> dm, then 50007 falls back to pomodoro_channel_id
    await updateUserSettings(client, 'u-idle', {
      notificationMode: 'silent',
    });
    sendDm.mockRejectedValueOnce({ code: 50007 });

    const tracker = createVcTracker({
      client,
      clock: fake.clock,
      notifications,
      progression,
    });

    await tracker.handleVoiceStateUpdate(null, makeVoiceState());
    const open = await getOpenVcSession(client, 'u-idle', 'g-idle');
    expect(open).not.toBeNull();
    expect(fake.getScheduled()).toHaveLength(1);
    expect(fake.getScheduled()[0].delay).toBe(VC_IDLE_CONSTANTS.CHECK_AFTER_MS);

    // Trigger >120m check-in
    fake.advanceBy(VC_IDLE_CONSTANTS.CHECK_AFTER_MS);
    await fake.triggerNext();

    const marked = await getSessionById(client, open!.session_id);
    expect(marked?.idle_check_sent_at).toBe(
      new Date(fake.getNow()).toISOString(),
    );

    // Mapped silent -> dm, attempted DM, fell back to ch-pomo-fallback with vc:idle_confirm button
    expect(sendDm).toHaveBeenCalledTimes(1);
    expect(sendChannelMessage).toHaveBeenCalledTimes(1);
    expect(sendChannelMessage.mock.calls[0][0]).toBe('ch-pomo-fallback');
    const payload = sendChannelMessage.mock.calls[0][1];
    expect(payload.components).toHaveLength(1);
    expect(JSON.stringify(payload.components)).toContain(
      `${VC_IDLE_CONFIRM_PREFIX}${open!.session_id}`,
    );

    // 10-minute expiry timer should now be scheduled
    expect(fake.getScheduled()).toHaveLength(1);
    expect(fake.getScheduled()[0].delay).toBe(
      VC_IDLE_CONSTANTS.RESPONSE_WINDOW_MS,
    );

    // Another user clicking is rejected ephemerally
    const otherClick = makeButtonInteraction(
      `${VC_IDLE_CONFIRM_PREFIX}${open!.session_id}`,
      'u-intruder',
    );
    await handleInteractionCreate(otherClick.interaction, {
      db: client,
      vcTracker: tracker,
    } as never);
    expect(otherClick.reply).toHaveBeenCalledWith(
      expect.objectContaining({ flags: MessageFlags.Ephemeral }),
    );
    expect(otherClick.update).not.toHaveBeenCalled();

    // Owner clicks within 10m (at +4m) -> confirms, resets next 120m window, updates button to disabled Confirmed!
    fake.advanceBy(4 * 60_000);
    const confirmMs = fake.getNow();
    const ownerClick = makeButtonInteraction(
      `${VC_IDLE_CONFIRM_PREFIX}${open!.session_id}`,
      'u-idle',
    );
    await handleInteractionCreate(ownerClick.interaction, {
      db: client,
      vcTracker: tracker,
    } as never);

    expect(ownerClick.update).toHaveBeenCalledTimes(1);
    const updateArg = ownerClick.update.mock.calls[0][0];
    expect(JSON.stringify(updateArg.components)).toContain(
      'Confirmed! Keep studying',
    );

    const confirmed = await getSessionById(client, open!.session_id);
    expect(confirmed?.idle_check_sent_at).toBeNull();
    expect(confirmed?.idle_confirmed_at).toBe(new Date(confirmMs).toISOString());

    // Old 10m expiry was replaced by a new >120m check timer
    expect(fake.getScheduled()).toHaveLength(1);
    expect(fake.getScheduled()[0].delay).toBe(VC_IDLE_CONSTANTS.CHECK_AFTER_MS);

    tracker.stop();
  });

  it('closes expired idle check-in at idle_check_sent_at (no free AFK minutes) and awards Phase 2 progression', async () => {
    const startMs = Date.UTC(2026, 2, 15, 10, 0, 0);
    const fake = createFakeClock(startMs);
    const { notifications, sendDm } = createMockNotifications();
    const progression = createProgressionService();

    await upsertGuildSettings(client, 'g-no-pomo', {
      pomodoro_channel_id: null,
      study_vc_channel_ids: ['vc-room'],
    });
    await updateUserSettings(client, 'u-exp', {
      notificationMode: 'channel',
    });

    const tracker = createVcTracker({
      client,
      clock: fake.clock,
      notifications,
      progression,
    });

    await tracker.handleVoiceStateUpdate(
      null,
      makeVoiceState({
        guildId: 'g-no-pomo',
        userId: 'u-exp',
        channelId: 'vc-room',
      }),
    );

    // Trigger >120m check-in (fallbackChannelId falls back to session.channel_id = 'vc-room' when pomodoro_channel_id is null)
    fake.advanceBy(VC_IDLE_CONSTANTS.CHECK_AFTER_MS);
    const sentMs = fake.getNow();
    await fake.triggerNext();

    // Advance 10m and fire expiry
    fake.advanceBy(VC_IDLE_CONSTANTS.RESPONSE_WINDOW_MS);
    await fake.triggerNext();

    const closed = await getOpenVcSession(client, 'u-exp', 'g-no-pomo');
    expect(closed).toBeNull();

    const row = await client.execute(
      "SELECT status, ended_at, duration_minutes, xp_earned FROM study_sessions WHERE user_id = 'u-exp'",
    );
    expect(row.rows).toHaveLength(1);
    expect(row.rows[0].status).toBe('completed');
    // Ended at idle_check_sent_at (120m), NOT +10m AFK wait (130m)
    expect(row.rows[0].ended_at).toBe(new Date(sentMs).toISOString());
    expect(Number(row.rows[0].duration_minutes)).toBe(120);
    expect(Number(row.rows[0].xp_earned)).toBe(120);

    const user = await getUser(client, 'u-exp');
    expect(user?.total_xp).toBe(120);
    expect(user?.level).toBe(2);
    expect((await getOrInitStreak(client, 'u-exp')).current_streak).toBe(1);
    void sendDm;

    tracker.stop();
  });

  it('serializes concurrent click vs VC leave/deafen and click vs expiry without double-closing', async () => {
    const startMs = Date.UTC(2026, 2, 15, 10, 0, 0);
    const fake = createFakeClock(startMs);
    const { notifications } = createMockNotifications();
    const progression = createProgressionService();

    const tracker = createVcTracker({
      client,
      clock: fake.clock,
      notifications,
      progression,
    });

    await tracker.handleVoiceStateUpdate(null, makeVoiceState());
    const open = await getOpenVcSession(client, 'u-idle', 'g-idle');
    expect(open).not.toBeNull();

    // Trigger check-in
    fake.advanceBy(VC_IDLE_CONSTANTS.CHECK_AFTER_MS);
    await fake.triggerNext();

    // Race confirmIdleCheckIn vs VC deafen/leave
    fake.advanceBy(2 * 60_000);
    const [leaveRes, confirmRes] = await Promise.all([
      tracker.handleVoiceStateUpdate(
        makeVoiceState(),
        makeVoiceState({ selfDeaf: true }),
      ),
      tracker.confirmIdleCheckIn(open!.session_id, 'u-idle'),
    ]);
    void leaveRes;

    // Leave ran first in userQueues -> closed session; confirmIdleCheckIn sees already_ended and does not re-open or double-credit
    expect(confirmRes).toEqual({ ok: false, reason: 'already_ended' });
    expect(await getOpenVcSession(client, 'u-idle', 'g-idle')).toBeNull();

    const user = await getUser(client, 'u-idle');
    expect(user?.total_sessions).toBe(1);
    expect(user?.total_focus_minutes).toBe(122);

    tracker.stop();
  });

  it('recovers Sweep 1 expired idle_check_sent_at before recovered_stale capping, handles late GUILD_CREATE, and clears timers on stop()', async () => {
    const nowMs = Date.UTC(2026, 2, 15, 16, 0, 0);
    const fake = createFakeClock(nowMs);
    const { notifications } = createMockNotifications();
    const progression = createProgressionService();

    const tracker = createVcTracker({
      client,
      clock: fake.clock,
      notifications,
      progression,
    });

    // 1) Session started 5h ago, idle_check_sent_at 15m ago (>10m expired):
    //    even though user is still in VC or absent, Sweep 1 must close it as 'completed' up to idle_check_sent_at (~285m), NOT 30m recovered_stale!
    const startedMs = nowMs - 300 * 60_000;
    const sentMs = nowMs - 15 * 60_000;
    const expSession = await openVcSession(client, {
      userId: 'u-sweep-exp',
      guildId: 'g-idle',
      channelId: 'vc-study',
      startedAt: new Date(startedMs).toISOString(),
    });
    await updateVcIdleCheckState(client, expSession.sessionId!, {
      type: 'mark_sent',
      sentAt: new Date(sentMs).toISOString(),
    });

    // 2) Open session with pending idle_check_sent_at <10m ago (2m ago) still in VC
    const pendingSession = await openVcSession(client, {
      userId: 'u-late-pending',
      guildId: 'g-idle',
      channelId: 'vc-study',
      startedAt: new Date(nowMs - 122 * 60_000).toISOString(),
    });
    await updateVcIdleCheckState(client, pendingSession.sessionId!, {
      type: 'mark_sent',
      sentAt: new Date(nowMs - 2 * 60_000).toISOString(),
    });

    // Simulate late GUILD_CREATE event
    const fakeGuild = {
      id: 'g-idle',
      afkChannelId: 'vc-afk',
      voiceStates: {
        cache: new Map([
          [
            'u-sweep-exp',
            {
              id: 'u-sweep-exp',
              guild: { id: 'g-idle', afkChannelId: 'vc-afk' },
              channelId: 'vc-study',
              channel: { type: GUILD_VOICE_CHANNEL_TYPE },
              member: { user: { bot: false, username: 's1' }, displayName: 'S1' },
              selfDeaf: false,
              serverDeaf: false,
              selfMute: false,
              suppress: false,
            },
          ],
          [
            'u-late-pending',
            {
              id: 'u-late-pending',
              guild: { id: 'g-idle', afkChannelId: 'vc-afk' },
              channelId: 'vc-study',
              channel: { type: GUILD_VOICE_CHANNEL_TYPE },
              member: { user: { bot: false, username: 's2' }, displayName: 'S2' },
              selfDeaf: false,
              serverDeaf: false,
              selfMute: false,
              suppress: false,
            },
          ],
        ]),
      },
    } as unknown as Guild;

    await handleGuildCreateEvent(fakeGuild, tracker);

    // u-sweep-exp was closed at idle_check_sent_at (285m, status='completed') and NOT re-adopted in Sweep 2
    const expAfter = await getSessionById(client, expSession.sessionId!);
    expect(expAfter?.status).toBe('completed');
    expect(expAfter?.duration_minutes).toBe(285);
    expect(expAfter?.ended_at).toBe(new Date(sentMs).toISOString());
    expect(await getOpenVcSession(client, 'u-sweep-exp', 'g-idle')).toBeNull();

    // u-late-pending stays open and has a remaining ~8m expiry timer scheduled
    expect(
      await getOpenVcSession(client, 'u-late-pending', 'g-idle'),
    ).not.toBeNull();
    const scheduled = fake.getScheduled();
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0].delay).toBe(8 * 60_000);

    // stop() cancels all pending timers cleanly
    tracker.stop();
    expect(fake.getScheduled()).toHaveLength(0);
  });
});
