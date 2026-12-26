import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Client } from '@libsql/client';
import type { VoiceState } from 'discord.js';
import { createDbClient, initSchema } from '../../src/db/client.js';
import {
  getGuildSettings,
  upsertGuildSettings,
} from '../../src/db/repositories/guildRepo.js';
import {
  createPomodoro,
  pausePomodoro,
} from '../../src/db/repositories/pomodoroRepo.js';
import {
  getOpenVcSession,
  openVcSession,
} from '../../src/db/repositories/sessionRepo.js';
import { getUser } from '../../src/db/repositories/userRepo.js';
import { mapDiscordVoiceState } from '../../src/discord/events/voiceStateUpdate.js';
import {
  createVcTracker,
  GUILD_STAGE_VOICE_CHANNEL_TYPE,
  GUILD_VOICE_CHANNEL_TYPE,
  isEligibleVcState,
  type VcVoiceState,
} from '../../src/services/vcTracker.js';

function makeVoiceState(overrides: Partial<VcVoiceState> = {}): VcVoiceState {
  return {
    guildId: 'g1',
    userId: 'u1',
    username: 'student1',
    displayName: 'Student One',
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

describe('VcTracker integration', () => {
  let client: Client;

  beforeEach(async () => {
    client = createDbClient(':memory:');
    await initSchema(client);
    await upsertGuildSettings(client, 'g1', {
      study_vc_channel_ids: ['vc-study', 'vc-study-2'],
      allow_vc_tracking: 1,
      pause_on_deafen: 1,
    });
  });

  afterEach(() => {
    client.close();
  });

  it('evaluates isEligibleVcState rules accurately', async () => {
    const settings = await getGuildSettings(client, 'g1');

    expect(isEligibleVcState(makeVoiceState(), settings)).toBe(true);
    // selfMute is explicitly allowed
    expect(
      isEligibleVcState(makeVoiceState({ selfMute: true }), settings),
    ).toBe(true);

    // Exclusions
    expect(isEligibleVcState(makeVoiceState({ isBot: true }), settings)).toBe(
      false,
    );
    expect(
      isEligibleVcState(makeVoiceState({ channelId: null }), settings),
    ).toBe(false);
    expect(
      isEligibleVcState(
        makeVoiceState({ channelType: GUILD_STAGE_VOICE_CHANNEL_TYPE }),
        settings,
      ),
    ).toBe(false);
    expect(
      isEligibleVcState(makeVoiceState({ channelId: 'vc-afk' }), settings),
    ).toBe(false);
    expect(
      isEligibleVcState(makeVoiceState({ channelId: 'vc-general' }), settings),
    ).toBe(false);
    expect(
      isEligibleVcState(makeVoiceState({ suppress: true }), settings),
    ).toBe(false);
    expect(
      isEligibleVcState(makeVoiceState({ selfDeaf: true }), settings),
    ).toBe(false);
    expect(
      isEligibleVcState(makeVoiceState({ serverDeaf: true }), settings),
    ).toBe(false);

    // When pause_on_deafen = 0, deafened users remain eligible
    const relaxed = { ...settings, pause_on_deafen: 0 };
    expect(
      isEligibleVcState(makeVoiceState({ selfDeaf: true }), relaxed),
    ).toBe(true);
  });

  it('discards <10m VC sessions, credits >=10m sessions with xp_earned=0, and pauses on deafen', async () => {
    let nowMs = Date.UTC(2026, 2, 15, 10, 0, 0);
    const tracker = createVcTracker({ client, now: () => nowMs });

    // Join vc-study at t=0
    await tracker.handleVoiceStateUpdate(null, makeVoiceState());
    expect(await getOpenVcSession(client, 'u1', 'g1')).not.toBeNull();

    // Self-mute stays open
    nowMs += 5 * 60_000;
    await tracker.handleVoiceStateUpdate(
      makeVoiceState(),
      makeVoiceState({ selfMute: true }),
    );
    expect(await getOpenVcSession(client, 'u1', 'g1')).not.toBeNull();

    // Self-deafen at t=8m -> closes (<10m -> cancelled, 0 mins)
    nowMs += 3 * 60_000;
    await tracker.handleVoiceStateUpdate(
      makeVoiceState({ selfMute: true }),
      makeVoiceState({ selfDeaf: true }),
    );
    expect(await getOpenVcSession(client, 'u1', 'g1')).toBeNull();
    expect((await getUser(client, 'u1'))?.total_focus_minutes).toBe(0);

    // Undeafen at t=10m -> opens new segment
    nowMs += 2 * 60_000;
    await tracker.handleVoiceStateUpdate(
      makeVoiceState({ selfDeaf: true }),
      makeVoiceState(),
    );
    expect(await getOpenVcSession(client, 'u1', 'g1')).not.toBeNull();

    // Switch channel at t=25m (15m elapsed) -> credits 15m and opens new segment in vc-study-2
    nowMs += 15 * 60_000;
    await tracker.handleVoiceStateUpdate(
      makeVoiceState({ channelId: 'vc-study' }),
      makeVoiceState({ channelId: 'vc-study-2' }),
    );
    const open2 = await getOpenVcSession(client, 'u1', 'g1');
    expect(open2?.channel_id).toBe('vc-study-2');
    expect((await getUser(client, 'u1'))?.total_focus_minutes).toBe(15);

    // Leave at t=40m (15m elapsed) -> credits another 15m (total 30m)
    nowMs += 15 * 60_000;
    await tracker.handleVoiceStateUpdate(
      makeVoiceState({ channelId: 'vc-study-2' }),
      makeVoiceState({ channelId: null, channelType: null }),
    );
    expect(await getOpenVcSession(client, 'u1', 'g1')).toBeNull();

    const user = await getUser(client, 'u1');
    expect(user?.total_focus_minutes).toBe(30);
    expect(user?.total_sessions).toBe(2);
    expect(user?.total_xp).toBe(0);

    const sessions = await client.execute(
      "SELECT status, duration_minutes, xp_earned FROM study_sessions WHERE user_id = 'u1' ORDER BY session_id ASC",
    );
    expect(sessions.rows.map((r) => ({
      status: r.status,
      duration_minutes: Number(r.duration_minutes),
      xp_earned: Number(r.xp_earned),
    }))).toEqual([
      { status: 'cancelled', duration_minutes: 0, xp_earned: 0 },
      { status: 'completed', duration_minutes: 15, xp_earned: 0 },
      { status: 'completed', duration_minutes: 15, xp_earned: 0 },
    ]);
  });

  it('prevents double-counting while a Pomodoro is running, but resumes eligibility when paused', async () => {
    let nowMs = Date.UTC(2026, 2, 15, 10, 0, 0);
    const tracker = createVcTracker({ client, now: () => nowMs });

    const pomo = await createPomodoro(client, {
      guildId: 'g1',
      channelId: 'c1',
      hostUserId: 'u1',
      mode: 'solo',
      workMinutes: 25,
      shortBreakMinutes: 5,
      longBreakMinutes: 15,
      totalCycles: 1,
      nowMs,
    });
    if (!pomo.ok) throw new Error('failed to create pomodoro');

    // Joining tracked VC while Pomodoro is running does NOT open a VC session
    await tracker.handleVoiceStateUpdate(null, makeVoiceState());
    expect(await getOpenVcSession(client, 'u1', 'g1')).toBeNull();

    // Pausing Pomodoro allows VC tracking to open
    nowMs += 5 * 60_000;
    await pausePomodoro(client, pomo.pomodoro.pomodoro_id, nowMs);

    await tracker.handleVoiceStateUpdate(
      makeVoiceState(),
      makeVoiceState({ selfMute: true }),
    );
    expect(await getOpenVcSession(client, 'u1', 'g1')).not.toBeNull();
  });

  it('performs 2-sweep GUILD_CREATE reconciliation (keep, stale <=15m vs >15m capped 30m, >16h cap, adopt)', async () => {
    const nowMs = Date.UTC(2026, 2, 15, 14, 0, 0);
    const tracker = createVcTracker({ client, now: () => nowMs });

    // u-keep: open 20m ago, still in vc-study -> kept open
    await openVcSession(client, {
      userId: 'u-keep',
      guildId: 'g1',
      channelId: 'vc-study',
      startedAt: new Date(nowMs - 20 * 60_000).toISOString(),
    });

    // u-16h: open 17h ago, still in vc-study -> closed as recovered_stale capped at 30m
    await openVcSession(client, {
      userId: 'u-16h',
      guildId: 'g1',
      channelId: 'vc-study',
      startedAt: new Date(nowMs - 17 * 3600_000).toISOString(),
    });

    // u-short-left: open 12m ago (<=15m), now absent -> closed completed 12m
    await openVcSession(client, {
      userId: 'u-short-left',
      guildId: 'g1',
      channelId: 'vc-study',
      startedAt: new Date(nowMs - 12 * 60_000).toISOString(),
    });

    // u-long-left: open 90m ago (>15m), now absent -> closed recovered_stale capped at 30m
    await openVcSession(client, {
      userId: 'u-long-left',
      guildId: 'g1',
      channelId: 'vc-study',
      startedAt: new Date(nowMs - 90 * 60_000).toISOString(),
    });

    // u-pomo: active running pomodoro -> NOT adopted
    await createPomodoro(client, {
      guildId: 'g1',
      channelId: 'c1',
      hostUserId: 'u-pomo',
      mode: 'solo',
      workMinutes: 25,
      shortBreakMinutes: 5,
      longBreakMinutes: 15,
      totalCycles: 1,
      nowMs,
    });

    const result = await tracker.reconcileGuildOnCreate('g1', [
      makeVoiceState({ userId: 'u-keep', channelId: 'vc-study' }),
      makeVoiceState({ userId: 'u-16h', channelId: 'vc-study' }),
      makeVoiceState({ userId: 'u-adopt', channelId: 'vc-study', selfMute: true }),
      makeVoiceState({ userId: 'u-deaf', channelId: 'vc-study', selfDeaf: true }),
      makeVoiceState({ userId: 'u-stage', channelId: 'vc-study', channelType: GUILD_STAGE_VOICE_CHANNEL_TYPE }),
      makeVoiceState({ userId: 'u-bot', channelId: 'vc-study', isBot: true }),
      makeVoiceState({ userId: 'u-pomo', channelId: 'vc-study' }),
    ]);

    expect(result).toEqual({
      closed: 3,
      kept: 1,
      adopted: 2,
    });

    expect(await getOpenVcSession(client, 'u-keep', 'g1')).not.toBeNull();
    const u16hNew = await getOpenVcSession(client, 'u-16h', 'g1');
    expect(u16hNew?.started_at).toBe(new Date(nowMs).toISOString());
    expect(await getOpenVcSession(client, 'u-adopt', 'g1')).not.toBeNull();
    expect(await getOpenVcSession(client, 'u-deaf', 'g1')).toBeNull();
    expect(await getOpenVcSession(client, 'u-stage', 'g1')).toBeNull();
    expect(await getOpenVcSession(client, 'u-bot', 'g1')).toBeNull();
    expect(await getOpenVcSession(client, 'u-pomo', 'g1')).toBeNull();

    expect((await getUser(client, 'u-16h'))?.total_focus_minutes).toBe(30);
    expect((await getUser(client, 'u-short-left'))?.total_focus_minutes).toBe(12);
    expect((await getUser(client, 'u-long-left'))?.total_focus_minutes).toBe(30);
  });

  it('detects bot self via client.user.id in mapDiscordVoiceState without cached member or user', () => {
    const baseState = {
      guild: { id: 'g1', afkChannelId: 'vc-afk' },
      channelId: 'vc-study',
      channel: { type: GUILD_VOICE_CHANNEL_TYPE },
      member: undefined,
      selfDeaf: true,
      serverDeaf: false,
      selfMute: false,
      suppress: false,
    };

    const botState = {
      ...baseState,
      id: 'bot-1',
      client: {
        user: { id: 'bot-1' },
        users: { cache: new Map() },
      },
    } as unknown as VoiceState;
    expect(mapDiscordVoiceState(botState).isBot).toBe(true);

    const humanState = {
      ...baseState,
      id: 'user-1',
      client: {
        user: { id: 'bot-1' },
        users: { cache: new Map() },
      },
    } as unknown as VoiceState;
    expect(mapDiscordVoiceState(humanState).isBot).toBe(false);

    const undefinedClientUserState = {
      ...baseState,
      id: 'user-2',
      client: {
        user: undefined,
        users: { cache: new Map() },
      },
    } as unknown as VoiceState;
    expect(mapDiscordVoiceState(undefinedClientUserState).isBot).toBe(false);

    const nullClientUserState = {
      ...baseState,
      id: 'user-3',
      client: {
        user: null,
        users: { cache: new Map() },
      },
    } as unknown as VoiceState;
    expect(mapDiscordVoiceState(nullClientUserState).isBot).toBe(false);
  });
});
