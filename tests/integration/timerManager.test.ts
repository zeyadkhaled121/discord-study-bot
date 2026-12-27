import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Client } from '@libsql/client';
import { TIMER_CONSTANTS } from '../../src/config/constants.js';
import { createDbClient, initSchema } from '../../src/db/client.js';
import {
  ensureGuildSettings,
  upsertGuildSettings,
} from '../../src/db/repositories/guildRepo.js';
import {
  createPomodoro,
  getPomodoroById,
  joinGroupPomodoro,
  pausePomodoro,
} from '../../src/db/repositories/pomodoroRepo.js';
import { recordCompletedSessionIdempotent } from '../../src/db/repositories/sessionRepo.js';
import {
  ensureUser,
  getUser,
  updateUserSettings,
} from '../../src/db/repositories/userRepo.js';
import type { AppLogger } from '../../src/logging/logger.js';
import {
  createNotificationService,
  type DiscordRestAdapter,
} from '../../src/services/notificationService.js';
import {
  createTimerManager,
  type TimerClock,
} from '../../src/services/timerManager.js';
import type { VoiceAlertPort } from '../../src/services/voiceAlertService.js';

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
    editChannelMessage,
  };
}

describe('TimerManager integration', () => {
  let client: Client;

  beforeEach(async () => {
    client = createDbClient(':memory:');
    await initSchema(client);
  });

  afterEach(() => {
    client.close();
  });

  it('clamps single setTimeout to <= 6 hours (21,600,000 ms)', async () => {
    const startMs = Date.UTC(2026, 2, 15, 10, 0, 0);
    const fake = createFakeClock(startMs);
    const { notifications } = createMockNotifications();
    const tm = createTimerManager({
      client,
      notifications,
      clock: fake.clock,
    });

    await ensureGuildSettings(client, 'g1');
    await ensureUser(client, 'u1');

    // Insert a running timer ending 10 hours in the future (outside normal 120m UI cap, e.g. long clock skew)
    const tenHoursLater = new Date(startMs + 10 * 3600_000).toISOString();
    const res = await client.execute({
      sql: `INSERT INTO active_pomodoros (
              guild_id, channel_id, host_user_id, mode, phase, status,
              cycle_number, total_cycles, work_minutes, short_break_minutes, long_break_minutes,
              started_at, ends_at, participants
            ) VALUES ('g1', 'c1', 'u1', 'solo', 'work', 'running', 1, 1, 25, 5, 15, ?, ?, '["u1"]')
            RETURNING *`,
      args: [new Date(startMs).toISOString(), tenHoursLater],
    });
    const pomoId = Number(res.rows[0].pomodoro_id);

    const report = await tm.rehydrateOnBoot();
    expect(report.rehydratedFuture).toBe(1);
    expect(tm.getActiveCount()).toBe(1);

    const scheduled = fake.getScheduled();
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0].delay).toBe(TIMER_CONSTANTS.MAX_TIMEOUT_MS);

    // Firing the 6h clamped wake does NOT complete the timer early (4h remaining)
    fake.advanceBy(TIMER_CONSTANTS.MAX_TIMEOUT_MS);
    fake.triggerNext();
    await tm.waitForPendingWake();

    const rowAfter6h = await getPomodoroById(client, pomoId);
    expect(rowAfter6h?.status).toBe('running');
    expect(tm.getActiveCount()).toBe(1);
    expect(fake.getScheduled()[0].delay).toBe(4 * 3600_000);

    tm.stop();
  });

  it('recovers 3 overdue tiers accurately on boot without duplicate XP or auto-advance', async () => {
    const bootMs = Date.UTC(2026, 2, 15, 12, 0, 0);
    const fake = createFakeClock(bootMs);
    const { notifications, sendChannelMessage } = createMockNotifications();
    const onGroupUpdated = vi.fn();

    const tm = createTimerManager({
      client,
      notifications,
      clock: fake.clock,
      onGroupPomodoroUpdated: onGroupUpdated,
    });

    await ensureGuildSettings(client, 'g1');
    await ensureUser(client, 'u-t1');
    await ensureUser(client, 'u-t2w');
    await ensureUser(client, 'u-t2b');
    await ensureUser(client, 'u-t3');
    await ensureUser(client, 'u-fut');

    // Tier 1: group work overdue by 5 minutes -> completed + credited
    const t1Start = new Date(bootMs - 30 * 60_000).toISOString();
    const t1End = new Date(bootMs - 5 * 60_000).toISOString();
    const t1 = await client.execute({
      sql: `INSERT INTO active_pomodoros (
              guild_id, channel_id, message_id, host_user_id, mode, phase, status,
              cycle_number, total_cycles, work_minutes, short_break_minutes, long_break_minutes,
              started_at, ends_at, participants
            ) VALUES ('g1', 'c-t1', 'm-t1', 'u-t1', 'group', 'work', 'running', 1, 4, 25, 5, 15, ?, ?, '["u-t1","u-t2w"]')
            RETURNING pomodoro_id`,
      args: [t1Start, t1End],
    });
    const t1Id = Number(t1.rows[0].pomodoro_id);

    // Tier 2 work: solo work overdue by 45 minutes -> completed + credited, no auto-advance
    const t2wStart = new Date(bootMs - 70 * 60_000).toISOString();
    const t2wEnd = new Date(bootMs - 45 * 60_000).toISOString();
    const t2w = await client.execute({
      sql: `INSERT INTO active_pomodoros (
              guild_id, channel_id, host_user_id, mode, phase, status,
              cycle_number, total_cycles, work_minutes, short_break_minutes, long_break_minutes,
              started_at, ends_at, participants
            ) VALUES ('g1', 'c-t2w', 'u-t2w', 'solo', 'work', 'running', 1, 4, 25, 5, 15, ?, ?, '["u-t2w"]')
            RETURNING pomodoro_id`,
      args: [t2wStart, t2wEnd],
    });
    const t2wId = Number(t2w.rows[0].pomodoro_id);

    // Tier 2 break: overdue by 30 minutes -> completed with 0 credit, no auto-advance
    const t2bStart = new Date(bootMs - 35 * 60_000).toISOString();
    const t2bEnd = new Date(bootMs - 30 * 60_000).toISOString();
    const t2b = await client.execute({
      sql: `INSERT INTO active_pomodoros (
              guild_id, channel_id, host_user_id, mode, phase, status,
              cycle_number, total_cycles, work_minutes, short_break_minutes, long_break_minutes,
              started_at, ends_at, participants
            ) VALUES ('g1', 'c-t2b', 'u-t2b', 'solo', 'short_break', 'running', 1, 4, 25, 5, 15, ?, ?, '["u-t2b"]')
            RETURNING pomodoro_id`,
      args: [t2bStart, t2bEnd],
    });
    const t2bId = Number(t2b.rows[0].pomodoro_id);

    // Tier 3: overdue by 3 hours -> expired_stale, 0 credit
    const t3Start = new Date(bootMs - 205 * 60_000).toISOString();
    const t3End = new Date(bootMs - 180 * 60_000).toISOString();
    const t3 = await client.execute({
      sql: `INSERT INTO active_pomodoros (
              guild_id, channel_id, host_user_id, mode, phase, status,
              cycle_number, total_cycles, work_minutes, short_break_minutes, long_break_minutes,
              started_at, ends_at, participants
            ) VALUES ('g1', 'c-t3', 'u-t3', 'solo', 'work', 'running', 1, 4, 25, 5, 15, ?, ?, '["u-t3"]')
            RETURNING pomodoro_id`,
      args: [t3Start, t3End],
    });
    const t3Id = Number(t3.rows[0].pomodoro_id);

    // Future: ends in 10m -> stays running
    await createPomodoro(client, {
      guildId: 'g1',
      channelId: 'c-fut',
      hostUserId: 'u-fut',
      mode: 'solo',
      workMinutes: 25,
      shortBreakMinutes: 5,
      longBreakMinutes: 15,
      totalCycles: 2,
      nowMs: bootMs - 15 * 60_000,
    });

    const report = await tm.rehydrateOnBoot();
    expect(report).toEqual({
      rehydratedFuture: 1,
      tier1Recovered: 1,
      tier2Recovered: 2,
      tier3ExpiredStale: 1,
    });

    expect((await getPomodoroById(client, t1Id))?.status).toBe('completed');
    expect((await getPomodoroById(client, t2wId))?.status).toBe('completed');
    expect((await getPomodoroById(client, t2bId))?.status).toBe('completed');
    expect((await getPomodoroById(client, t3Id))?.status).toBe('expired_stale');

    // u-t1 got 25m from Tier 1 group
    expect((await getUser(client, 'u-t1'))?.total_focus_minutes).toBe(25);
    // u-t2w got 25m from Tier 1 group + 25m from Tier 2 work = 50m
    expect((await getUser(client, 'u-t2w'))?.total_focus_minutes).toBe(50);
    // u-t2b (break) and u-t3 (>2h stale) got 0m
    expect((await getUser(client, 'u-t2b'))?.total_focus_minutes).toBe(0);
    expect((await getUser(client, 'u-t3'))?.total_focus_minutes).toBe(0);

    // Group callback fired only for Tier 1 group pomodoro
    expect(onGroupUpdated).toHaveBeenCalledTimes(1);
    expect(onGroupUpdated.mock.calls[0][0].pomodoro_id).toBe(t1Id);

    // 4 overdue notifications sent
    expect(sendChannelMessage).toHaveBeenCalledTimes(4);

    // Verify all study_sessions have xp_earned = 0 and Tier 1 group marked is_coworking = 1
    const sessions = await client.execute('SELECT * FROM study_sessions');
    expect(sessions.rows).toHaveLength(3);
    expect(sessions.rows.every((r) => Number(r.xp_earned) === 0)).toBe(true);
    const t1Session = sessions.rows.find(
      (r) => Number(r.pomodoro_id) === t1Id && String(r.user_id) === 'u-t1',
    );
    expect(Number(t1Session?.is_coworking)).toBe(1);

    tm.stop();
  });

  it('prevents double-credit on concurrent onWake vs stopPomodoro race and pre-existing idempotency key', async () => {
    const startMs = Date.UTC(2026, 2, 15, 10, 0, 0);
    const fake = createFakeClock(startMs);
    const { notifications } = createMockNotifications();
    const tm = createTimerManager({
      client,
      notifications,
      clock: fake.clock,
    });

    const created = await createPomodoro(client, {
      guildId: 'g1',
      channelId: 'c1',
      hostUserId: 'u1',
      mode: 'solo',
      workMinutes: 25,
      shortBreakMinutes: 5,
      longBreakMinutes: 15,
      totalCycles: 1,
      nowMs: startMs,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    tm.registerTimer(created.pomodoro);
    fake.setNow(startMs + 25 * 60_000);

    // Race onWake and stopPomodoro concurrently
    const [wakeResult, stopResult] = await Promise.all([
      tm.onWake(),
      tm.stopPomodoro(created.pomodoro.pomodoro_id, startMs + 25 * 60_000),
    ]);
    void wakeResult;

    // Only one should win the transition; total sessions = 1 and user minutes = 25
    const sessions = await client.execute(
      "SELECT * FROM study_sessions WHERE user_id = 'u1'",
    );
    expect(sessions.rows).toHaveLength(1);
    expect(Number(sessions.rows[0].duration_minutes)).toBe(25);
    expect(Number(sessions.rows[0].xp_earned)).toBe(0);

    const user = await getUser(client, 'u1');
    expect(user?.total_focus_minutes).toBe(25);
    expect(user?.total_sessions).toBe(1);

    // Second stop call returns stopped: false
    if (stopResult.stopped) {
      const finalRow = await getPomodoroById(client, created.pomodoro.pomodoro_id);
      expect(finalRow?.status).toBe('cancelled');
    } else {
      const finalRow = await getPomodoroById(client, created.pomodoro.pomodoro_id);
      expect(finalRow?.status).toBe('completed');
    }

    // Verify incrementUserStats is strictly gated on inserted === true even if idempotency_key already exists
    const created2 = await createPomodoro(client, {
      guildId: 'g1',
      channelId: 'c1',
      hostUserId: 'u1',
      mode: 'solo',
      workMinutes: 25,
      shortBreakMinutes: 5,
      longBreakMinutes: 15,
      totalCycles: 1,
      nowMs: startMs + 30 * 60_000,
    });
    expect(created2.ok).toBe(true);
    if (!created2.ok) return;

    await recordCompletedSessionIdempotent(client, {
      userId: 'u1',
      guildId: 'g1',
      sourceType: 'pomodoro',
      pomodoroId: created2.pomodoro.pomodoro_id,
      isCoworking: false,
      startedAt: created2.pomodoro.started_at,
      endedAt: new Date(startMs + 55 * 60_000).toISOString(),
      localDate: '2026-03-15',
      durationMinutes: 25,
      idempotencyKey: `pomo:${created2.pomodoro.pomodoro_id}:c1:u1`,
    });

    tm.registerTimer(created2.pomodoro);
    fake.setNow(startMs + 55 * 60_000);
    await tm.onWake();

    // User stats must NOT increment a second time for the duplicate key
    const userAfterDup = await getUser(client, 'u1');
    expect(userAfterDup?.total_focus_minutes).toBe(25);
    expect(userAfterDup?.total_sessions).toBe(1);

    tm.stop();
  });

  it('computes exact paused, running, and break stop-credit math', async () => {
    const startMs = Date.UTC(2026, 2, 15, 10, 0, 0);
    const fake = createFakeClock(startMs);
    const { notifications } = createMockNotifications();
    const tm = createTimerManager({
      client,
      notifications,
      clock: fake.clock,
    });

    // 1) Running < 10m -> 0 credit
    const p1 = await createPomodoro(client, {
      guildId: 'g1',
      channelId: 'c1',
      hostUserId: 'u-short',
      mode: 'solo',
      workMinutes: 25,
      shortBreakMinutes: 5,
      longBreakMinutes: 15,
      totalCycles: 1,
      nowMs: startMs,
    });
    if (!p1.ok) throw new Error('failed p1');
    const r1 = await tm.stopPomodoro(p1.pomodoro.pomodoro_id, startMs + 9 * 60_000);
    expect(r1).toMatchObject({ stopped: true, creditedMinutes: 0 });
    expect((await getUser(client, 'u-short'))?.total_focus_minutes).toBe(0);

    // 2) Running 14m elapsed -> 14m credited
    const p2 = await createPomodoro(client, {
      guildId: 'g1',
      channelId: 'c1',
      hostUserId: 'u-run',
      mode: 'solo',
      workMinutes: 25,
      shortBreakMinutes: 5,
      longBreakMinutes: 15,
      totalCycles: 1,
      nowMs: startMs,
    });
    if (!p2.ok) throw new Error('failed p2');
    const r2 = await tm.stopPomodoro(p2.pomodoro.pomodoro_id, startMs + 14 * 60_000);
    expect(r2).toMatchObject({ stopped: true, creditedMinutes: 14 });
    expect((await getUser(client, 'u-run'))?.total_focus_minutes).toBe(14);

    // 3) Paused at 12m elapsed (13m remaining) and stopped 1 hour later -> still credits 12m
    const p3 = await createPomodoro(client, {
      guildId: 'g1',
      channelId: 'c1',
      hostUserId: 'u-pause',
      mode: 'solo',
      workMinutes: 25,
      shortBreakMinutes: 5,
      longBreakMinutes: 15,
      totalCycles: 1,
      nowMs: startMs,
    });
    if (!p3.ok) throw new Error('failed p3');
    const paused = await pausePomodoro(
      client,
      p3.pomodoro.pomodoro_id,
      startMs + 12 * 60_000,
    );
    expect(paused?.status).toBe('paused');
    expect(paused?.remaining_seconds).toBe(13 * 60);

    const r3 = await tm.stopPomodoro(p3.pomodoro.pomodoro_id, startMs + 72 * 60_000);
    expect(r3).toMatchObject({ stopped: true, creditedMinutes: 12 });
    expect((await getUser(client, 'u-pause'))?.total_focus_minutes).toBe(12);

    // 4) Break phase stop -> 0 credit
    const p4 = await createPomodoro(client, {
      guildId: 'g1',
      channelId: 'c1',
      hostUserId: 'u-brk',
      mode: 'solo',
      workMinutes: 25,
      shortBreakMinutes: 15,
      longBreakMinutes: 20,
      totalCycles: 2,
      nowMs: startMs,
    });
    if (!p4.ok) throw new Error('failed p4');
    tm.registerTimer(p4.pomodoro);
    fake.setNow(startMs + 25 * 60_000);
    await tm.onWake(); // moves to short_break, credits 25m for cycle 1

    const duringBreak = await getPomodoroById(client, p4.pomodoro.pomodoro_id);
    expect(duringBreak?.phase).toBe('short_break');

    const r4 = await tm.stopPomodoro(
      p4.pomodoro.pomodoro_id,
      startMs + 37 * 60_000,
    );
    expect(r4).toMatchObject({ stopped: true, creditedMinutes: 0 });
    expect((await getUser(client, 'u-brk'))?.total_focus_minutes).toBe(25);

    tm.stop();
  });

  it('restores a cancelled Pomodoro at the saved phase, cycle, and remaining time, and blocks conflicts', async () => {
    const startMs = Date.UTC(2026, 2, 15, 10, 0, 0);
    const fake = createFakeClock(startMs);
    const { notifications } = createMockNotifications();
    const tm = createTimerManager({
      client,
      notifications,
      clock: fake.clock,
    });

    const created = await createPomodoro(client, {
      guildId: 'g1',
      channelId: 'c1',
      hostUserId: 'u-restore',
      mode: 'solo',
      workMinutes: 25,
      shortBreakMinutes: 5,
      longBreakMinutes: 15,
      totalCycles: 2,
      nowMs: startMs,
    });
    if (!created.ok) throw new Error('failed create');
    tm.registerTimer(created.pomodoro);

    // Complete cycle 1 work -> short_break (5m)
    fake.advanceBy(25 * 60_000);
    await tm.onWake();
    let state = await getPomodoroById(client, created.pomodoro.pomodoro_id);
    expect(state?.phase).toBe('short_break');
    expect(state?.cycle_number).toBe(1);

    // Cancel 2m into the break -> remaining 3m is saved
    fake.advanceBy(2 * 60_000);
    const stopped = await tm.stopPomodoro(
      created.pomodoro.pomodoro_id,
      fake.getNow(),
    );
    expect(stopped.stopped).toBe(true);
    expect(stopped.pomodoro?.status).toBe('cancelled');
    expect(stopped.pomodoro?.phase).toBe('short_break');
    expect(stopped.pomodoro?.cycle_number).toBe(1);
    expect(stopped.pomodoro?.remaining_seconds).toBe(3 * 60);
    expect(tm.getActiveCount()).toBe(0);

    // A new active solo session for the same user blocks restore
    const other = await createPomodoro(client, {
      guildId: 'g1',
      channelId: 'c1',
      hostUserId: 'u-restore',
      mode: 'solo',
      workMinutes: 25,
      shortBreakMinutes: 5,
      longBreakMinutes: 15,
      totalCycles: 1,
      nowMs: fake.getNow(),
    });
    if (!other.ok) throw new Error('failed other');
    const blocked = await tm.restorePomodoro(
      created.pomodoro.pomodoro_id,
      fake.getNow(),
    );
    expect(blocked).toEqual({ restored: false, reason: 'already_in_pomodoro' });

    // Remove the conflicting session, wait 10m, then restore the cancelled one
    await tm.stopPomodoro(other.pomodoro.pomodoro_id, fake.getNow());
    fake.advanceBy(10 * 60_000);
    const restoreAt = fake.getNow();
    const restored = await tm.restorePomodoro(
      created.pomodoro.pomodoro_id,
      restoreAt,
    );
    expect(restored.restored).toBe(true);
    expect(restored.pomodoro?.status).toBe('running');
    expect(restored.pomodoro?.phase).toBe('short_break');
    expect(restored.pomodoro?.cycle_number).toBe(1);
    expect(restored.pomodoro?.remaining_seconds).toBeNull();
    expect(restored.pomodoro?.ends_at).toBe(
      new Date(restoreAt + 3 * 60_000).toISOString(),
    );
    expect(tm.getActiveCount()).toBe(1);

    // Finishing the restored 3m break advances to cycle 2 work
    fake.advanceBy(3 * 60_000);
    await tm.onWake();
    state = await getPomodoroById(client, created.pomodoro.pomodoro_id);
    expect(state?.phase).toBe('work');
    expect(state?.cycle_number).toBe(2);
    expect(state?.status).toBe('running');
    expect(state?.phase_credited_minutes).toBe(0);

    tm.stop();
  });

  it('eliminates a cancelled Pomodoro forever and blocks active or missing rows', async () => {
    const startMs = Date.UTC(2026, 2, 15, 10, 0, 0);
    const fake = createFakeClock(startMs);
    const { notifications } = createMockNotifications();
    const tm = createTimerManager({
      client,
      notifications,
      clock: fake.clock,
    });

    const created = await createPomodoro(client, {
      guildId: 'g1',
      channelId: 'c1',
      hostUserId: 'u-elim',
      mode: 'solo',
      workMinutes: 25,
      shortBreakMinutes: 5,
      longBreakMinutes: 15,
      totalCycles: 2,
      nowMs: startMs,
    });
    if (!created.ok) throw new Error('failed create');
    const id = created.pomodoro.pomodoro_id;
    tm.registerTimer(created.pomodoro);

    expect(await tm.eliminatePomodoro(id)).toEqual({
      eliminated: false,
      reason: 'not_cancelled',
    });
    expect((await getPomodoroById(client, id))?.status).toBe('running');

    fake.advanceBy(10 * 60_000);
    const stopped = await tm.stopPomodoro(id, fake.getNow());
    expect(stopped.stopped).toBe(true);
    expect(stopped.pomodoro?.status).toBe('cancelled');

    const eliminated = await tm.eliminatePomodoro(id);
    expect(eliminated.eliminated).toBe(true);
    expect(eliminated.pomodoro?.pomodoro_id).toBe(id);
    expect(await getPomodoroById(client, id)).toBeNull();

    expect(await tm.restorePomodoro(id, fake.getNow())).toEqual({
      restored: false,
      reason: 'not_found',
    });
    expect(await tm.eliminatePomodoro(id)).toEqual({
      eliminated: false,
      reason: 'not_found',
    });

    tm.stop();
  });

  it('progresses full multi-cycle group state machine (work -> short_break -> work -> long_break -> completed)', async () => {
    const startMs = Date.UTC(2026, 2, 15, 10, 0, 0);
    const fake = createFakeClock(startMs);
    const { notifications } = createMockNotifications();
    const onGroupUpdated = vi.fn();

    await upsertGuildSettings(client, 'g-multi', {
      cycles_before_long_break: 2,
    });

    const tm = createTimerManager({
      client,
      notifications,
      clock: fake.clock,
      onGroupPomodoroUpdated: onGroupUpdated,
    });

    const grp = await createPomodoro(client, {
      guildId: 'g-multi',
      channelId: 'c-multi',
      hostUserId: 'u-host',
      mode: 'group',
      workMinutes: 25,
      shortBreakMinutes: 5,
      longBreakMinutes: 15,
      totalCycles: 2,
      nowMs: startMs,
    });
    if (!grp.ok) throw new Error('failed create group');

    const joined = await joinGroupPomodoro(
      client,
      grp.pomodoro.pomodoro_id,
      'u-peer',
    );
    if (!joined.ok) throw new Error('failed join group');

    tm.registerTimer(joined.pomodoro);

    // Cycle 1 work (25m) -> short_break (5m)
    fake.advanceBy(25 * 60_000);
    fake.triggerNext();
    await tm.waitForPendingWake();

    let state = await getPomodoroById(client, grp.pomodoro.pomodoro_id);
    expect(state?.phase).toBe('short_break');
    expect(state?.cycle_number).toBe(1);
    expect(state?.status).toBe('running');

    // Cycle 1 short_break (5m) -> Cycle 2 work (25m)
    fake.advanceBy(5 * 60_000);
    fake.triggerNext();
    await tm.waitForPendingWake();

    state = await getPomodoroById(client, grp.pomodoro.pomodoro_id);
    expect(state?.phase).toBe('work');
    expect(state?.cycle_number).toBe(2);
    expect(state?.status).toBe('running');

    // Cycle 2 work (25m) -> long_break (15m) because 2 % cycles_before_long_break (2) === 0
    fake.advanceBy(25 * 60_000);
    fake.triggerNext();
    await tm.waitForPendingWake();

    state = await getPomodoroById(client, grp.pomodoro.pomodoro_id);
    expect(state?.phase).toBe('long_break');
    expect(state?.cycle_number).toBe(2);
    expect(state?.status).toBe('running');

    // Cycle 2 long_break (15m) -> completed
    fake.advanceBy(15 * 60_000);
    fake.triggerNext();
    await tm.waitForPendingWake();

    state = await getPomodoroById(client, grp.pomodoro.pomodoro_id);
    expect(state?.status).toBe('completed');
    expect(tm.getActiveCount()).toBe(0);

    // Both participants credited 50m across 2 sessions, xp_earned = 0, coworking = 1
    expect((await getUser(client, 'u-host'))?.total_focus_minutes).toBe(50);
    expect((await getUser(client, 'u-peer'))?.total_focus_minutes).toBe(50);
    expect((await getUser(client, 'u-host'))?.total_sessions).toBe(2);
    expect((await getUser(client, 'u-peer'))?.total_sessions).toBe(2);

    const sessions = await client.execute('SELECT * FROM study_sessions');
    expect(sessions.rows).toHaveLength(4);
    expect(sessions.rows.every((r) => Number(r.xp_earned) === 0)).toBe(true);
    expect(sessions.rows.every((r) => Number(r.is_coworking) === 1)).toBe(true);
    expect(onGroupUpdated).toHaveBeenCalledTimes(4);

    tm.stop();
  });

  it('uses guild_settings.pomodoro_channel_id for 50007 DM fallback and channel notices while preserving pomodoro.channel_id on group embed callback', async () => {
    const startMs = Date.UTC(2026, 2, 15, 10, 0, 0);
    const fake = createFakeClock(startMs);
    const { notifications, sendDm, sendChannelMessage } =
      createMockNotifications();
    const onGroupUpdated = vi.fn();

    await upsertGuildSettings(client, 'g-setup', {
      pomodoro_channel_id: 'ch-dedicated-pomo',
    });

    const tm = createTimerManager({
      client,
      notifications,
      clock: fake.clock,
      onGroupPomodoroUpdated: onGroupUpdated,
    });

    // 1) Solo session started in ch-origin with DM closed (50007) -> falls back to ch-dedicated-pomo
    sendDm.mockRejectedValueOnce({ code: 50007 });
    const solo = await createPomodoro(client, {
      guildId: 'g-setup',
      channelId: 'ch-origin',
      hostUserId: 'u-dm-closed',
      mode: 'solo',
      workMinutes: 25,
      shortBreakMinutes: 5,
      longBreakMinutes: 15,
      totalCycles: 1,
      nowMs: startMs,
    });
    if (!solo.ok) throw new Error('failed solo create');

    tm.registerTimer(solo.pomodoro);
    fake.advanceBy(25 * 60_000);
    fake.triggerNext();
    await tm.waitForPendingWake();

    expect(sendDm).toHaveBeenCalledTimes(1);
    expect(sendChannelMessage).toHaveBeenCalledWith(
      'ch-dedicated-pomo',
      expect.objectContaining({
        content: expect.stringContaining('<@u-dm-closed>'),
      }),
    );

    // 2) Group session started in ch-origin -> channel notice goes to ch-dedicated-pomo,
    //    while onGroupPomodoroUpdated keeps pomodoro.channel_id === 'ch-origin'
    const grp = await createPomodoro(client, {
      guildId: 'g-setup',
      channelId: 'ch-origin',
      hostUserId: 'u-grp-host',
      mode: 'group',
      workMinutes: 25,
      shortBreakMinutes: 5,
      longBreakMinutes: 15,
      totalCycles: 1,
      nowMs: fake.getNow(),
    });
    if (!grp.ok) throw new Error('failed grp create');

    tm.registerTimer(grp.pomodoro);
    fake.advanceBy(25 * 60_000);
    fake.triggerNext();
    await tm.waitForPendingWake();

    expect(sendChannelMessage).toHaveBeenLastCalledWith(
      'ch-dedicated-pomo',
      expect.objectContaining({
        content: expect.stringContaining('<@u-grp-host>'),
      }),
    );
    expect(onGroupUpdated).toHaveBeenCalledTimes(1);
    expect(onGroupUpdated.mock.calls[0][0].channel_id).toBe('ch-origin');

    // 3) Boot recovery notice also targets ch-dedicated-pomo while preserving channel_id on group callback
    const overdueRes = await client.execute({
      sql: `INSERT INTO active_pomodoros (
              guild_id, channel_id, message_id, host_user_id, mode, phase, status,
              cycle_number, total_cycles, work_minutes, short_break_minutes, long_break_minutes,
              started_at, ends_at, participants
            ) VALUES ('g-setup', 'ch-origin', 'msg-rec', 'u-grp-host', 'group', 'work', 'running', 1, 1, 25, 5, 15, ?, ?, '["u-grp-host"]')
            RETURNING pomodoro_id`,
      args: [
        new Date(fake.getNow() - 30 * 60_000).toISOString(),
        new Date(fake.getNow() - 5 * 60_000).toISOString(),
      ],
    });
    expect(overdueRes.rows).toHaveLength(1);

    await tm.rehydrateOnBoot();
    expect(sendChannelMessage).toHaveBeenLastCalledWith(
      'ch-dedicated-pomo',
      expect.objectContaining({
        content: expect.stringContaining('Brief restart recovered'),
      }),
    );
    expect(onGroupUpdated).toHaveBeenCalledTimes(2);
    expect(onGroupUpdated.mock.calls[1][0].channel_id).toBe('ch-origin');

    tm.stop();
  });

  it('triggers voiceAlerts across all 4 live processDueTimer transitions for both Solo and Group sessions', async () => {
    const startMs = Date.UTC(2026, 2, 15, 10, 0, 0);
    const fake = createFakeClock(startMs);
    const { notifications } = createMockNotifications();
    const enqueuePomodoroAlert = vi.fn().mockResolvedValue(undefined);
    const voiceAlerts: VoiceAlertPort = {
      enqueuePomodoroAlert,
      stop: vi.fn(),
    };

    await upsertGuildSettings(client, 'g-va', {
      cycles_before_long_break: 2,
    });

    const tm = createTimerManager({
      client,
      notifications,
      voiceAlerts,
      clock: fake.clock,
    });

    // Solo 2-cycle session covers:
    // 1) work -> short_break ('work_complete')
    // 2) short_break -> work ('break_complete')
    // 3) work -> long_break ('work_complete')
    // 4) long_break -> completed ('pomodoro_complete')
    const solo2 = await createPomodoro(client, {
      guildId: 'g-va',
      channelId: 'c-va-1',
      hostUserId: 'u-solo-va',
      mode: 'solo',
      workMinutes: 25,
      shortBreakMinutes: 5,
      longBreakMinutes: 15,
      totalCycles: 2,
      nowMs: fake.getNow(),
    });
    if (!solo2.ok) throw new Error('failed solo2 create');
    tm.registerTimer(solo2.pomodoro);

    const advanceAndWake = async (minutes: number) => {
      fake.advanceBy(minutes * 60_000);
      fake.triggerNext();
      await tm.waitForPendingWake();
      await Promise.resolve();
      await Promise.resolve();
    };

    await advanceAndWake(25); // work -> short_break
    await advanceAndWake(5);  // short_break -> work
    await advanceAndWake(25); // work -> long_break
    await advanceAndWake(15); // long_break -> completed

    // Solo 1-cycle session covers branch 2: work -> completed ('pomodoro_complete')
    const solo1 = await createPomodoro(client, {
      guildId: 'g-va',
      channelId: 'c-va-1',
      hostUserId: 'u-solo-va',
      mode: 'solo',
      workMinutes: 25,
      shortBreakMinutes: 5,
      longBreakMinutes: 15,
      totalCycles: 1,
      nowMs: fake.getNow(),
    });
    if (!solo1.ok) throw new Error('failed solo1 create');
    tm.registerTimer(solo1.pomodoro);
    await advanceAndWake(25); // work -> completed

    // Group 2-cycle and 1-cycle sessions cover all 4 transitions for group mode
    const grp2 = await createPomodoro(client, {
      guildId: 'g-va',
      channelId: 'c-va-grp',
      hostUserId: 'u-grp-host',
      mode: 'group',
      workMinutes: 25,
      shortBreakMinutes: 5,
      longBreakMinutes: 15,
      totalCycles: 2,
      nowMs: fake.getNow(),
    });
    if (!grp2.ok) throw new Error('failed grp2 create');
    const joined2 = await joinGroupPomodoro(
      client,
      grp2.pomodoro.pomodoro_id,
      'u-grp-peer',
    );
    if (!joined2.ok) throw new Error('failed grp2 join');
    tm.registerTimer(joined2.pomodoro);

    await advanceAndWake(25); // work -> short_break
    await advanceAndWake(5);  // short_break -> work
    await advanceAndWake(25); // work -> long_break
    await advanceAndWake(15); // long_break -> completed

    const grp1 = await createPomodoro(client, {
      guildId: 'g-va',
      channelId: 'c-va-grp',
      hostUserId: 'u-grp-host',
      mode: 'group',
      workMinutes: 25,
      shortBreakMinutes: 5,
      longBreakMinutes: 15,
      totalCycles: 1,
      nowMs: fake.getNow(),
    });
    if (!grp1.ok) throw new Error('failed grp1 create');
    tm.registerTimer(grp1.pomodoro);
    await advanceAndWake(25); // work -> completed

    expect(enqueuePomodoroAlert.mock.calls.map((c) => c[0])).toEqual([
      {
        guildId: 'g-va',
        participantIds: ['u-solo-va'],
        hostUserId: 'u-solo-va',
        reason: 'work_complete',
        pomodoroId: solo2.pomodoro.pomodoro_id,
      },
      {
        guildId: 'g-va',
        participantIds: ['u-solo-va'],
        hostUserId: 'u-solo-va',
        reason: 'break_complete',
        pomodoroId: solo2.pomodoro.pomodoro_id,
      },
      {
        guildId: 'g-va',
        participantIds: ['u-solo-va'],
        hostUserId: 'u-solo-va',
        reason: 'work_complete',
        pomodoroId: solo2.pomodoro.pomodoro_id,
      },
      {
        guildId: 'g-va',
        participantIds: ['u-solo-va'],
        hostUserId: 'u-solo-va',
        reason: 'pomodoro_complete',
        pomodoroId: solo2.pomodoro.pomodoro_id,
      },
      {
        guildId: 'g-va',
        participantIds: ['u-solo-va'],
        hostUserId: 'u-solo-va',
        reason: 'pomodoro_complete',
        pomodoroId: solo1.pomodoro.pomodoro_id,
      },
      {
        guildId: 'g-va',
        participantIds: ['u-grp-host', 'u-grp-peer'],
        hostUserId: 'u-grp-host',
        reason: 'work_complete',
        pomodoroId: grp2.pomodoro.pomodoro_id,
      },
      {
        guildId: 'g-va',
        participantIds: ['u-grp-host', 'u-grp-peer'],
        hostUserId: 'u-grp-host',
        reason: 'break_complete',
        pomodoroId: grp2.pomodoro.pomodoro_id,
      },
      {
        guildId: 'g-va',
        participantIds: ['u-grp-host', 'u-grp-peer'],
        hostUserId: 'u-grp-host',
        reason: 'work_complete',
        pomodoroId: grp2.pomodoro.pomodoro_id,
      },
      {
        guildId: 'g-va',
        participantIds: ['u-grp-host', 'u-grp-peer'],
        hostUserId: 'u-grp-host',
        reason: 'pomodoro_complete',
        pomodoroId: grp2.pomodoro.pomodoro_id,
      },
      {
        guildId: 'g-va',
        participantIds: ['u-grp-host'],
        hostUserId: 'u-grp-host',
        reason: 'pomodoro_complete',
        pomodoroId: grp1.pomodoro.pomodoro_id,
      },
    ]);

    tm.stop();
  });

  it('skips voiceAlerts for Solo notification_mode: silent and never triggers on stopPomodoro or rehydrateOnBoot', async () => {
    const startMs = Date.UTC(2026, 2, 15, 10, 0, 0);
    const fake = createFakeClock(startMs);
    const { notifications } = createMockNotifications();
    const enqueuePomodoroAlert = vi.fn().mockResolvedValue(undefined);
    const voiceAlerts: VoiceAlertPort = {
      enqueuePomodoroAlert,
      stop: vi.fn(),
    };

    await ensureGuildSettings(client, 'g-silent');
    await updateUserSettings(client, 'u-silent', {
      notificationMode: 'silent',
    });

    const tm = createTimerManager({
      client,
      notifications,
      voiceAlerts,
      clock: fake.clock,
    });

    // 1) Solo silent -> completes cleanly without voice alert
    const silentSolo = await createPomodoro(client, {
      guildId: 'g-silent',
      channelId: 'c-1',
      hostUserId: 'u-silent',
      mode: 'solo',
      workMinutes: 25,
      shortBreakMinutes: 5,
      longBreakMinutes: 15,
      totalCycles: 1,
      nowMs: fake.getNow(),
    });
    if (!silentSolo.ok) throw new Error('failed silentSolo create');
    tm.registerTimer(silentSolo.pomodoro);
    fake.advanceBy(25 * 60_000);
    fake.triggerNext();
    await tm.waitForPendingWake();
    await Promise.resolve();
    await Promise.resolve();

    expect((await getPomodoroById(client, silentSolo.pomodoro.pomodoro_id))?.status).toBe('completed');
    expect(enqueuePomodoroAlert).not.toHaveBeenCalled();

    // 2) stopPomodoro -> does NOT trigger voice alert
    const stoppedPomo = await createPomodoro(client, {
      guildId: 'g-silent',
      channelId: 'c-2',
      hostUserId: 'u-loud',
      mode: 'solo',
      workMinutes: 25,
      shortBreakMinutes: 5,
      longBreakMinutes: 15,
      totalCycles: 1,
      nowMs: fake.getNow(),
    });
    if (!stoppedPomo.ok) throw new Error('failed stoppedPomo create');
    await tm.stopPomodoro(
      stoppedPomo.pomodoro.pomodoro_id,
      fake.getNow() + 10 * 60_000,
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(enqueuePomodoroAlert).not.toHaveBeenCalled();

    // 3) rehydrateOnBoot (Tier 1, Tier 2, Tier 3, future) -> does NOT trigger voice alert
    await ensureUser(client, 'u-loud');
    await ensureUser(client, 'u-loud2');
    await ensureUser(client, 'u-loud3');
    await client.execute({
      sql: `INSERT INTO active_pomodoros (
              guild_id, channel_id, host_user_id, mode, phase, status,
              cycle_number, total_cycles, work_minutes, short_break_minutes, long_break_minutes,
              started_at, ends_at, participants
            ) VALUES
              ('g-silent', 'c-t1', 'u-loud', 'solo', 'work', 'running', 1, 1, 25, 5, 15, ?, ?, '["u-loud"]'),
              ('g-silent', 'c-t2', 'u-loud2', 'group', 'work', 'running', 1, 1, 25, 5, 15, ?, ?, '["u-loud2"]'),
              ('g-silent', 'c-t3', 'u-loud3', 'solo', 'work', 'running', 1, 1, 25, 5, 15, ?, ?, '["u-loud3"]')`,
      args: [
        new Date(fake.getNow() - 30 * 60_000).toISOString(),
        new Date(fake.getNow() - 5 * 60_000).toISOString(),
        new Date(fake.getNow() - 70 * 60_000).toISOString(),
        new Date(fake.getNow() - 45 * 60_000).toISOString(),
        new Date(fake.getNow() - 205 * 60_000).toISOString(),
        new Date(fake.getNow() - 180 * 60_000).toISOString(),
      ],
    });

    const report = await tm.rehydrateOnBoot();
    expect(report).toMatchObject({
      tier1Recovered: 1,
      tier2Recovered: 1,
      tier3ExpiredStale: 1,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(enqueuePomodoroAlert).not.toHaveBeenCalled();

    tm.stop();
  });

  it('does not break timer state transitions or text/DM notifications when voiceAlerts rejects or throws synchronously', async () => {
    const startMs = Date.UTC(2026, 2, 15, 10, 0, 0);
    const fake = createFakeClock(startMs);
    const { notifications, sendDm, sendChannelMessage } =
      createMockNotifications();
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      stop: vi.fn(async () => {}),
    } as unknown as AppLogger;

    const enqueuePomodoroAlert = vi
      .fn()
      .mockRejectedValueOnce(new Error('async voice failure'))
      .mockImplementationOnce(() => {
        throw new Error('sync voice failure');
      });
    const voiceAlerts: VoiceAlertPort = {
      enqueuePomodoroAlert,
      stop: vi.fn(),
    };

    const tm = createTimerManager({
      client,
      notifications,
      voiceAlerts,
      logger,
      clock: fake.clock,
    });

    // 1) Async rejection on solo completion
    const solo = await createPomodoro(client, {
      guildId: 'g-err',
      channelId: 'c-1',
      hostUserId: 'u-err-1',
      mode: 'solo',
      workMinutes: 25,
      shortBreakMinutes: 5,
      longBreakMinutes: 15,
      totalCycles: 1,
      nowMs: fake.getNow(),
    });
    if (!solo.ok) throw new Error('failed solo create');
    tm.registerTimer(solo.pomodoro);
    fake.advanceBy(25 * 60_000);
    fake.triggerNext();
    await tm.waitForPendingWake();
    await Promise.resolve();
    await Promise.resolve();

    expect((await getPomodoroById(client, solo.pomodoro.pomodoro_id))?.status).toBe('completed');
    expect((await getUser(client, 'u-err-1'))?.total_focus_minutes).toBe(25);
    expect(sendDm).toHaveBeenCalledTimes(1);

    // 2) Synchronous throw on group phase transition
    const grp = await createPomodoro(client, {
      guildId: 'g-err',
      channelId: 'c-2',
      hostUserId: 'u-err-2',
      mode: 'group',
      workMinutes: 25,
      shortBreakMinutes: 5,
      longBreakMinutes: 15,
      totalCycles: 2,
      nowMs: fake.getNow(),
    });
    if (!grp.ok) throw new Error('failed grp create');
    tm.registerTimer(grp.pomodoro);
    fake.advanceBy(25 * 60_000);
    fake.triggerNext();
    await tm.waitForPendingWake();
    await Promise.resolve();
    await Promise.resolve();

    const grpRow = await getPomodoroById(client, grp.pomodoro.pomodoro_id);
    expect(grpRow?.phase).toBe('short_break');
    expect(grpRow?.status).toBe('running');
    expect(sendChannelMessage).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledTimes(2);

    tm.stop();
  });
});
