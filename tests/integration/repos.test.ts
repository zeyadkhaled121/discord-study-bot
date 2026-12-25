import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Client } from '@libsql/client';
import {
  createDbClient,
  getConsecutiveDbFailures,
  initSchema,
  resetConsecutiveDbFailures,
} from '../../src/db/client.js';
import {
  getGuildSettings,
  upsertGuildSettings,
} from '../../src/db/repositories/guildRepo.js';
import {
  advancePhaseAtomic,
  createPomodoro,
  findUserActivePomodoro,
  hasRunningPomodoro,
  joinGroupPomodoro,
  leaveGroupPomodoro,
  pausePomodoro,
  resumePomodoro,
  transitionStatusAtomic,
} from '../../src/db/repositories/pomodoroRepo.js';
import {
  closeAnyOpenVcSessionsForUser,
  getOpenVcSession,
  getUserStats,
  openVcSession,
  recordCompletedSessionIdempotent,
} from '../../src/db/repositories/sessionRepo.js';
import {
  addTask,
  clearTasks,
  listTasks,
  toggleTaskCompleted,
} from '../../src/db/repositories/taskRepo.js';
import {
  getUser,
  incrementUserStats,
  updateUserSettings,
} from '../../src/db/repositories/userRepo.js';

describe('Repositories integration', () => {
  let client: Client;

  beforeEach(async () => {
    resetConsecutiveDbFailures();
    client = createDbClient(':memory:');
    await initSchema(client);
  });

  afterEach(() => {
    client.close();
  });

  it('auto-upserts guild_settings and users before FK writes', async () => {
    const guild = await getGuildSettings(client, 'g-new');
    expect(guild.guild_id).toBe('g-new');
    expect(guild.default_work_min).toBe(25);

    const updated = await upsertGuildSettings(client, 'g-new', {
      pomodoro_channel_id: 'ch-1',
      study_vc_channel_ids: ['vc-1', 'vc-2'],
      allow_vc_tracking: 0,
    });
    expect(updated.pomodoro_channel_id).toBe('ch-1');
    expect(updated.study_vc_channel_ids).toEqual(['vc-1', 'vc-2']);
    expect(updated.allow_vc_tracking).toBe(0);

    const user = await updateUserSettings(client, 'u-new', {
      timezone: 'America/New_York',
      notificationMode: 'channel',
      dailyGoalMinutes: 90,
      publicWins: false,
      username: 'alice',
      displayName: 'Alice',
    });
    expect(user.timezone).toBe('America/New_York');
    expect(user.notification_mode).toBe('channel');
    expect(user.daily_goal_minutes).toBe(90);
    expect(user.public_wins).toBe(0);
  });

  it('enforces solo/group single-active-pomodoro, channel group uniqueness, and optimistic join/leave', async () => {
    const nowMs = Date.UTC(2026, 2, 15, 12, 0, 0);

    // Host starts solo in c1
    const solo = await createPomodoro(client, {
      guildId: 'g1',
      channelId: 'c1',
      hostUserId: 'u1',
      mode: 'solo',
      workMinutes: 25,
      shortBreakMinutes: 5,
      longBreakMinutes: 15,
      totalCycles: 4,
      nowMs,
    });
    expect(solo.ok).toBe(true);
    if (!solo.ok) return;

    expect(await hasRunningPomodoro(client, 'u1')).toBe(true);

    // Cannot start a second group pomodoro while in solo
    const dupStart = await createPomodoro(client, {
      guildId: 'g1',
      channelId: 'c1',
      hostUserId: 'u1',
      mode: 'group',
      workMinutes: 25,
      shortBreakMinutes: 5,
      longBreakMinutes: 15,
      totalCycles: 4,
      nowMs,
    });
    expect(dupStart).toEqual({ ok: false, reason: 'already_in_pomodoro' });

    // u2 starts group in c1
    const grp = await createPomodoro(client, {
      guildId: 'g1',
      channelId: 'c1',
      hostUserId: 'u2',
      mode: 'group',
      workMinutes: 25,
      shortBreakMinutes: 5,
      longBreakMinutes: 15,
      totalCycles: 4,
      nowMs,
    });
    expect(grp.ok).toBe(true);
    if (!grp.ok) return;

    // u3 cannot start another group in same channel c1
    const chDup = await createPomodoro(client, {
      guildId: 'g1',
      channelId: 'c1',
      hostUserId: 'u3',
      mode: 'group',
      workMinutes: 25,
      shortBreakMinutes: 5,
      longBreakMinutes: 15,
      totalCycles: 4,
      nowMs,
    });
    expect(chDup).toEqual({ ok: false, reason: 'channel_group_exists' });

    // u1 cannot join u2's group while active in solo
    const joinBlocked = await joinGroupPomodoro(client, grp.pomodoro.pomodoro_id, 'u1');
    expect(joinBlocked).toEqual({ ok: false, reason: 'already_in_pomodoro' });

    // Cannot join solo pomodoro
    const joinSolo = await joinGroupPomodoro(client, solo.pomodoro.pomodoro_id, 'u3');
    expect(joinSolo).toEqual({ ok: false, reason: 'not_group' });

    // u3 joins group cleanly
    const joined = await joinGroupPomodoro(client, grp.pomodoro.pomodoro_id, 'u3');
    expect(joined.ok).toBe(true);
    if (joined.ok) {
      expect(joined.pomodoro.participants).toEqual(['u2', 'u3']);
      expect(joined.pomodoro.version).toBe(2);
    }

    // Host u2 cannot leave
    const hostLeave = await leaveGroupPomodoro(client, grp.pomodoro.pomodoro_id, 'u2');
    expect(hostLeave).toEqual({ ok: false, reason: 'host_cannot_leave' });

    // u3 leaves cleanly
    const left = await leaveGroupPomodoro(client, grp.pomodoro.pomodoro_id, 'u3');
    expect(left.ok).toBe(true);
    if (left.ok) {
      expect(left.pomodoro.participants).toEqual(['u2']);
      expect(left.pomodoro.version).toBe(3);
    }

    // Pause clears running check for VC tracking, resume restores it
    const paused = await pausePomodoro(client, solo.pomodoro.pomodoro_id, nowMs + 60_000);
    expect(paused?.status).toBe('paused');
    expect(paused?.remaining_seconds).toBe(24 * 60);
    expect(await hasRunningPomodoro(client, 'u1')).toBe(false);
    expect(await findUserActivePomodoro(client, 'u1')).not.toBeNull();

    const resumed = await resumePomodoro(client, solo.pomodoro.pomodoro_id, nowMs + 120_000);
    expect(resumed?.status).toBe('running');
    expect(await hasRunningPomodoro(client, 'u1')).toBe(true);

    // Phase advance and atomic transition
    const advanced = await advancePhaseAtomic(
      client,
      solo.pomodoro.pomodoro_id,
      1,
      'work',
      'short_break',
      1,
      new Date(nowMs + 25 * 60_000).toISOString(),
      new Date(nowMs + 30 * 60_000).toISOString(),
    );
    expect(advanced?.phase).toBe('short_break');

    const stopped = await transitionStatusAtomic(
      client,
      solo.pomodoro.pomodoro_id,
      ['running', 'paused'],
      'cancelled',
    );
    expect(stopped?.status).toBe('cancelled');
    const secondStop = await transitionStatusAtomic(
      client,
      solo.pomodoro.pomodoro_id,
      ['running', 'paused'],
      'cancelled',
    );
    expect(secondStop).toBeNull();
  });

  it('enforces 20-open-task cap, sanitizes mentions, toggles, and clears', async () => {
    for (let i = 1; i <= 20; i++) {
      const res = await addTask(client, {
        userId: 'u-tasks',
        title: `Task ${i} @everyone`,
        estimatedPomodoros: 2,
      });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.task.title).not.toContain('@everyone');
      }
    }

    const capped = await addTask(client, {
      userId: 'u-tasks',
      title: 'Task 21',
    });
    expect(capped).toEqual({ ok: false, reason: 'task_cap_reached' });

    const tasks = await listTasks(client, 'u-tasks');
    expect(tasks).toHaveLength(20);

    const toggled = await toggleTaskCompleted(client, 'u-tasks', tasks[0].task_id);
    expect(toggled?.is_completed).toBe(1);

    // After completing 1 task, 19 are open so adding another succeeds
    const afterComplete = await addTask(client, {
      userId: 'u-tasks',
      title: 'Task 21 now allowed',
    });
    expect(afterComplete.ok).toBe(true);

    const cleared = await clearTasks(client, 'u-tasks', 'completed');
    expect(cleared).toBe(1);
  });

  it('deduplicates idempotent sessions, keeps xp_earned = 0, and computes stats with TZ grace', async () => {
    // Missing user returns clean zeroed defaults
    const emptyStats = await getUserStats(client, 'missing-user', Date.UTC(2026, 2, 15, 12, 0, 0));
    expect(emptyStats).toEqual({
      todayMinutes: 0,
      todaySessions: 0,
      weekMinutes: 0,
      weekSessions: 0,
      allTimeMinutes: 0,
      allTimeSessions: 0,
      pomodoroMinutes: 0,
      voiceMinutes: 0,
      dailyGoalMinutes: 60,
      timezone: 'UTC',
    });

    await updateUserSettings(client, 'u-stats', {
      timezone: 'UTC',
      dailyGoalMinutes: 120,
    });
    await getGuildSettings(client, 'g-stats');

    const first = await recordCompletedSessionIdempotent(client, {
      userId: 'u-stats',
      guildId: 'g-stats',
      sourceType: 'pomodoro',
      isCoworking: false,
      startedAt: '2026-03-15T10:00:00.000Z',
      endedAt: '2026-03-15T10:25:00.000Z',
      localDate: '2026-03-15',
      durationMinutes: 25,
      idempotencyKey: 'pomo:1:c1:u-stats',
    });
    expect(first.inserted).toBe(true);

    const duplicate = await recordCompletedSessionIdempotent(client, {
      userId: 'u-stats',
      guildId: 'g-stats',
      sourceType: 'pomodoro',
      isCoworking: false,
      startedAt: '2026-03-15T10:00:00.000Z',
      endedAt: '2026-03-15T10:25:00.000Z',
      localDate: '2026-03-15',
      durationMinutes: 25,
      idempotencyKey: 'pomo:1:c1:u-stats',
    });
    expect(duplicate).toEqual({ inserted: false });

    // Record a 6-day-old session (within 7d) and a 10-day-old session (all-time only)
    await recordCompletedSessionIdempotent(client, {
      userId: 'u-stats',
      guildId: 'g-stats',
      sourceType: 'voice',
      isCoworking: false,
      startedAt: '2026-03-09T10:00:00.000Z',
      endedAt: '2026-03-09T10:30:00.000Z',
      localDate: '2026-03-09',
      durationMinutes: 30,
      idempotencyKey: 'vc:1',
    });
    await recordCompletedSessionIdempotent(client, {
      userId: 'u-stats',
      guildId: 'g-stats',
      sourceType: 'pomodoro',
      isCoworking: false,
      startedAt: '2026-03-01T10:00:00.000Z',
      endedAt: '2026-03-01T10:50:00.000Z',
      localDate: '2026-03-01',
      durationMinutes: 50,
      idempotencyKey: 'pomo:old',
    });

    await incrementUserStats(client, 'u-stats', 25, 1);
    const u = await getUser(client, 'u-stats');
    expect(u?.total_xp).toBe(0);
    expect(u?.total_focus_minutes).toBe(25);

    const xpRows = await client.execute(
      "SELECT xp_earned FROM study_sessions WHERE user_id = 'u-stats'",
    );
    expect(xpRows.rows.every((r) => Number(r.xp_earned) === 0)).toBe(true);

    const stats = await getUserStats(
      client,
      'u-stats',
      Date.UTC(2026, 2, 15, 14, 0, 0),
    );
    expect(stats).toEqual({
      todayMinutes: 25,
      todaySessions: 1,
      weekMinutes: 55,
      weekSessions: 2,
      allTimeMinutes: 105,
      allTimeSessions: 3,
      pomodoroMinutes: 75,
      voiceMinutes: 30,
      dailyGoalMinutes: 120,
      timezone: 'UTC',
    });

    // Open VC session & closeAnyOpenVcSessionsForUser
    const opened = await openVcSession(client, {
      userId: 'u-stats',
      guildId: 'g-stats',
      channelId: 'vc-1',
      startedAt: new Date(Date.UTC(2026, 2, 15, 15, 0, 0)).toISOString(),
    });
    expect(opened.opened).toBe(true);
    expect(await getOpenVcSession(client, 'u-stats', 'g-stats')).not.toBeNull();

    const closed = await closeAnyOpenVcSessionsForUser(
      client,
      'u-stats',
      Date.UTC(2026, 2, 15, 15, 15, 0),
    );
    expect(closed).toHaveLength(1);
    expect(closed[0].status).toBe('completed');
    expect(closed[0].duration_minutes).toBe(15);
    expect(closed[0].xp_earned).toBe(0);
  });

  it('retries optimistic version conflicts up to 3 attempts outside write transactions', async () => {
    const grp = await createPomodoro(client, {
      guildId: 'g-opt',
      channelId: 'c-opt',
      hostUserId: 'host-1',
      mode: 'group',
      workMinutes: 25,
      shortBreakMinutes: 5,
      longBreakMinutes: 15,
      totalCycles: 4,
    });
    expect(grp.ok).toBe(true);
    if (!grp.ok) return;

    let simulatedConflicts = 0;
    const proxyClient = {
      ...client,
      async transaction(mode?: 'write' | 'read' | 'deferred') {
        const tx = await client.transaction(mode);
        return {
          ...tx,
          async execute(stmt: Parameters<typeof tx.execute>[0]) {
            const sql = typeof stmt === 'string' ? stmt : stmt.sql;
            if (
              sql.includes('UPDATE active_pomodoros') &&
              sql.includes('WHERE pomodoro_id = ? AND version = ?') &&
              simulatedConflicts < 1
            ) {
              simulatedConflicts += 1;
              await tx.execute({
                sql: 'UPDATE active_pomodoros SET version = version + 1 WHERE pomodoro_id = ?',
                args: [grp.pomodoro.pomodoro_id],
              });
            }
            return tx.execute(stmt);
          },
          commit: () => tx.commit(),
          rollback: () => tx.rollback(),
          close: () => tx.close(),
          get closed() {
            return tx.closed;
          },
        };
      },
    } as unknown as Client;

    const joined = await joinGroupPomodoro(
      proxyClient,
      grp.pomodoro.pomodoro_id,
      'guest-1',
    );
    expect(simulatedConflicts).toBe(1);
    expect(joined.ok).toBe(true);
    if (joined.ok) {
      expect(joined.pomodoro.participants).toEqual(['host-1', 'guest-1']);
      expect(joined.pomodoro.version).toBe(2);
    }

    // 3 consecutive conflicts exhaust retries and return { ok: false, reason: 'conflict' }
    let alwaysConflictCount = 0;
    const alwaysConflictClient = {
      ...client,
      async transaction(mode?: 'write' | 'read' | 'deferred') {
        const tx = await client.transaction(mode);
        return {
          ...tx,
          async execute(stmt: Parameters<typeof tx.execute>[0]) {
            const sql = typeof stmt === 'string' ? stmt : stmt.sql;
            if (
              sql.includes('UPDATE active_pomodoros') &&
              sql.includes('WHERE pomodoro_id = ? AND version = ?')
            ) {
              alwaysConflictCount += 1;
              await tx.execute({
                sql: 'UPDATE active_pomodoros SET version = version + 1 WHERE pomodoro_id = ?',
                args: [grp.pomodoro.pomodoro_id],
              });
            }
            return tx.execute(stmt);
          },
          commit: () => tx.commit(),
          rollback: () => tx.rollback(),
          close: () => tx.close(),
          get closed() {
            return tx.closed;
          },
        };
      },
    } as unknown as Client;

    const exhausted = await joinGroupPomodoro(
      alwaysConflictClient,
      grp.pomodoro.pomodoro_id,
      'guest-2',
    );
    expect(alwaysConflictCount).toBe(3);
    expect(exhausted).toEqual({ ok: false, reason: 'conflict' });
  });

  it('retries transient errors via withDbRetry, updates consecutiveDbFailures, and skips constraint retries', async () => {
    resetConsecutiveDbFailures();

    // 1. Transient failure in a repository call exhausts 3 attempts and increments consecutiveDbFailures
    let transientCalls = 0;
    const flakyClient = {
      ...client,
      async execute(stmt: Parameters<typeof client.execute>[0]) {
        transientCalls += 1;
        throw new Error('SQLITE_BUSY: database is locked');
      },
    } as unknown as Client;

    await expect(getGuildSettings(flakyClient, 'g-flaky')).rejects.toThrow(
      'SQLITE_BUSY',
    );
    expect(transientCalls).toBe(3);
    expect(getConsecutiveDbFailures()).toBe(1);

    // 2. Transient failure inside a transactional repository call rolls back cleanly before retry and recovers
    let txAttempts = 0;
    const recoveringTxClient = {
      ...client,
      async transaction(mode?: 'write' | 'read' | 'deferred') {
        const tx = await client.transaction(mode);
        return {
          ...tx,
          async execute(stmt: Parameters<typeof tx.execute>[0]) {
            const sql = typeof stmt === 'string' ? stmt : stmt.sql;
            if (sql.includes('INSERT INTO active_pomodoros') && txAttempts === 0) {
              txAttempts += 1;
              throw new Error('transient network timeout');
            }
            return tx.execute(stmt);
          },
          commit: () => tx.commit(),
          rollback: () => tx.rollback(),
          close: () => tx.close(),
          get closed() {
            return tx.closed;
          },
        };
      },
    } as unknown as Client;

    const recovered = await createPomodoro(recoveringTxClient, {
      guildId: 'g-recover',
      channelId: 'c-recover',
      hostUserId: 'u-recover',
      mode: 'solo',
      workMinutes: 25,
      shortBreakMinutes: 5,
      longBreakMinutes: 15,
      totalCycles: 4,
    });
    expect(txAttempts).toBe(1);
    expect(recovered.ok).toBe(true);
    expect(getConsecutiveDbFailures()).toBe(0);

    // 3. Constraint errors do NOT retry and do NOT increment consecutiveDbFailures
    let constraintCalls = 0;
    const constraintClient = {
      ...client,
      async execute(stmt: Parameters<typeof client.execute>[0]) {
        constraintCalls += 1;
        const err = new Error('CHECK constraint failed: daily_goal_minutes');
        (err as Error & { code: string }).code = 'SQLITE_CONSTRAINT_CHECK';
        throw err;
      },
    } as unknown as Client;

    await expect(
      updateUserSettings(constraintClient, 'u-recover', {
        dailyGoalMinutes: 5,
      }),
    ).rejects.toThrow('CHECK constraint failed');
    expect(constraintCalls).toBe(1);
    expect(getConsecutiveDbFailures()).toBe(0);
  });
});
