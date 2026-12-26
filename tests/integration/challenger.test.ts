import { existsSync, readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Client, Client as DbClient } from '@libsql/client';
import {
  ChannelType,
  GatewayIntentBits,
  PermissionsBitField,
  Routes,
  type AutocompleteInteraction,
  type ChatInputCommandInteraction,
  type ButtonInteraction,
  type Guild,
  type ModalSubmitInteraction,
} from 'discord.js';
import {
  computeLocalDate,
  LIMITS,
  sanitizeMentionText,
  TIMER_CONSTANTS,
} from '../../src/config/constants.js';
import { loadEnv } from '../../src/config/env.js';
import {
  createDbClient,
  getConsecutiveDbFailures,
  initSchema,
  pingDb,
  resetConsecutiveDbFailures,
  withDbRetry,
} from '../../src/db/client.js';
import {
  ensureGuildSettings,
  upsertGuildSettings,
} from '../../src/db/repositories/guildRepo.js';
import {
  createPomodoro,
  getPomodoroById,
  joinGroupPomodoro,
  leaveGroupPomodoro,
  pausePomodoro,
} from '../../src/db/repositories/pomodoroRepo.js';
import {
  getOpenVcSession,
  openVcSession,
} from '../../src/db/repositories/sessionRepo.js';
import { addTask } from '../../src/db/repositories/taskRepo.js';
import { ensureUser, getUser } from '../../src/db/repositories/userRepo.js';
import { createDiscordClient } from '../../src/discord/client.js';
import {
  handleAutocomplete,
  handleChatInputCommand,
  type BotDeps,
} from '../../src/discord/commands/index.js';
import { deployCommands } from '../../src/discord/deployCommands.js';
import { handleInteractionCreate } from '../../src/discord/events/interactionCreate.js';
import { handleGuildCreateEvent } from '../../src/discord/events/ready.js';
import { HealthcheckHeartbeat } from '../../src/health/heartbeat.js';
import { createHealthServer, type HealthServer } from '../../src/health/server.js';
import { createLogger } from '../../src/logging/logger.js';
import {
  createNotificationService,
  type DiscordRestAdapter,
} from '../../src/services/notificationService.js';
import { SlidingWindowRateLimiter } from '../../src/services/rateLimiter.js';
import {
  createTimerManager,
  type TimerClock,
} from '../../src/services/timerManager.js';
import {
  createVcTracker,
  GUILD_STAGE_VOICE_CHANNEL_TYPE,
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

function makeChatInteraction(opts: {
  commandName: string;
  subcommand?: string;
  userId?: string;
  guildId?: string;
  channelId?: string;
  strings?: Record<string, string | null>;
  integers?: Record<string, number | null>;
}) {
  const replies: unknown[] = [];
  const edits: unknown[] = [];
  let deferred = false;
  let replied = false;

  const interaction = {
    id: 'int-chal',
    type: 2,
    commandName: opts.commandName,
    guildId: opts.guildId ?? 'guild-1',
    channelId: opts.channelId ?? 'ch-1',
    channel: { type: ChannelType.GuildText },
    user: {
      id: opts.userId ?? 'user-1',
      username: 'challenger',
      globalName: 'Challenger',
    },
    member: { displayName: 'Challenger' },
    memberPermissions: new PermissionsBitField(),
    get deferred() {
      return deferred;
    },
    get replied() {
      return replied;
    },
    options: {
      getSubcommand: () => opts.subcommand ?? '',
      getString: (name: string) =>
        opts.strings && name in opts.strings ? opts.strings[name] : null,
      getInteger: (name: string) =>
        opts.integers && name in opts.integers ? opts.integers[name] : null,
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
      return { id: 'msg-chal' };
    }),
    editReply: vi.fn(async (payload: unknown) => {
      replied = true;
      edits.push(payload);
      return { id: 'msg-chal' };
    }),
    followUp: vi.fn(async (payload: unknown) => {
      replies.push(payload);
      return { id: 'msg-chal' };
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

function makeButtonInteraction(opts: {
  customId: string;
  userId: string;
  guildId?: string;
  channelId?: string;
}) {
  const replies: unknown[] = [];
  const updates: unknown[] = [];
  let deferred = false;
  let replied = false;

  const interaction = {
    id: `btn-${opts.userId}`,
    type: 3,
    customId: opts.customId,
    guildId: opts.guildId ?? 'guild-1',
    channelId: opts.channelId ?? 'ch-1',
    message: { id: 'msg-1' },
    user: {
      id: opts.userId,
      username: opts.userId,
      globalName: opts.userId,
    },
    member: { displayName: opts.userId },
    memberPermissions: new PermissionsBitField(),
    get deferred() {
      return deferred;
    },
    get replied() {
      return replied;
    },
    reply: vi.fn(async (payload: unknown) => {
      replied = true;
      replies.push(payload);
    }),
    deferUpdate: vi.fn(async () => {
      deferred = true;
    }),
    update: vi.fn(async (payload: unknown) => {
      replied = true;
      updates.push(payload);
    }),
    isAutocomplete: () => false,
    isChatInputCommand: () => false,
    isButton: () => true,
    isStringSelectMenu: () => false,
    isModalSubmit: () => false,
  };

  return {
    interaction: interaction as unknown as ButtonInteraction,
    replies,
    updates,
  };
}

function makeModalInteraction(opts: {
  customId: string;
  fields: Record<string, string>;
  userId?: string;
}) {
  const replies: unknown[] = [];
  const edits: unknown[] = [];
  let deferred = false;
  let replied = false;

  const interaction = {
    id: 'modal-chal',
    type: 5,
    customId: opts.customId,
    guildId: 'guild-1',
    channelId: 'ch-1',
    channel: { type: ChannelType.GuildText },
    user: {
      id: opts.userId ?? 'user-1',
      username: 'challenger',
      globalName: 'Challenger',
    },
    member: { displayName: 'Challenger' },
    memberPermissions: new PermissionsBitField(),
    get deferred() {
      return deferred;
    },
    get replied() {
      return replied;
    },
    fields: {
      getTextInputValue: (id: string) => opts.fields[id] ?? '',
    },
    deferReply: vi.fn(async (payload?: unknown) => {
      deferred = true;
      replies.push({ deferred: true, payload });
    }),
    reply: vi.fn(async (payload: unknown) => {
      replied = true;
      replies.push(payload);
    }),
    editReply: vi.fn(async (payload: unknown) => {
      replied = true;
      edits.push(payload);
      return { id: 'msg-modal' };
    }),
    isAutocomplete: () => false,
    isChatInputCommand: () => false,
    isButton: () => false,
    isStringSelectMenu: () => false,
    isModalSubmit: () => true,
  };

  return {
    interaction: interaction as unknown as ModalSubmitInteraction,
    replies,
    edits,
  };
}

describe('Gate 2 Empirical Challenger Probes', () => {
  let db: DbClient;

  beforeEach(async () => {
    resetConsecutiveDbFailures();
    db = createDbClient(':memory:');
    await initSchema(db);
  });

  afterEach(() => {
    db.close();
  });

  describe('1. Concurrency & Race Probes', () => {
    it('enforces single-active-session on concurrent createPomodoro bursts across solo and group', async () => {
      const nowMs = Date.UTC(2026, 2, 15, 10, 0, 0);
      const results = await Promise.all([
        createPomodoro(db, {
          guildId: 'g1',
          channelId: 'c1',
          hostUserId: 'u-race',
          mode: 'solo',
          workMinutes: 25,
          shortBreakMinutes: 5,
          longBreakMinutes: 15,
          totalCycles: 4,
          nowMs,
        }),
        createPomodoro(db, {
          guildId: 'g1',
          channelId: 'c2',
          hostUserId: 'u-race',
          mode: 'group',
          workMinutes: 25,
          shortBreakMinutes: 5,
          longBreakMinutes: 15,
          totalCycles: 4,
          nowMs,
        }),
        createPomodoro(db, {
          guildId: 'g1',
          channelId: 'c3',
          hostUserId: 'u-race',
          mode: 'solo',
          workMinutes: 50,
          shortBreakMinutes: 10,
          longBreakMinutes: 20,
          totalCycles: 2,
          nowMs,
        }),
      ]);

      const successes = results.filter((r) => r.ok);
      const failures = results.filter((r) => !r.ok);
      expect(successes).toHaveLength(1);
      expect(failures).toHaveLength(2);
      expect(failures.every((f) => !f.ok && f.reason === 'already_in_pomodoro')).toBe(
        true,
      );
    });

    it('handles concurrent joinGroupPomodoro and leaveGroupPomodoro optimistic version retries', async () => {
      const grp = await createPomodoro(db, {
        guildId: 'g1',
        channelId: 'c1',
        hostUserId: 'host-1',
        mode: 'group',
        workMinutes: 25,
        shortBreakMinutes: 5,
        longBreakMinutes: 15,
        totalCycles: 4,
      });
      if (!grp.ok) throw new Error('failed to create group');

      // Concurrent joins by 5 distinct users
      const joinResults = await Promise.all(
        ['p1', 'p2', 'p3', 'p4', 'p5'].map((uid) =>
          joinGroupPomodoro(db, grp.pomodoro.pomodoro_id, uid),
        ),
      );
      expect(joinResults.every((r) => r.ok)).toBe(true);

      const afterJoin = await getPomodoroById(db, grp.pomodoro.pomodoro_id);
      expect(afterJoin?.participants).toHaveLength(6);
      expect(afterJoin?.version).toBe(6);

      // Optimistic conflict retry on leaveGroupPomodoro (1 conflict -> succeeds on retry, 3 conflicts -> 'conflict')
      let simulatedConflicts = 0;
      const retryProxy = {
        ...db,
        async transaction(mode?: 'write' | 'read' | 'deferred') {
          const tx = await db.transaction(mode);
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

      const leftWithRetry = await leaveGroupPomodoro(
        retryProxy,
        grp.pomodoro.pomodoro_id,
        'p1',
      );
      expect(simulatedConflicts).toBe(1);
      expect(leftWithRetry.ok).toBe(true);

      // Exhaust 3 retries on leaveGroupPomodoro
      let alwaysConflict = 0;
      const failProxy = {
        ...db,
        async transaction(mode?: 'write' | 'read' | 'deferred') {
          const tx = await db.transaction(mode);
          return {
            ...tx,
            async execute(stmt: Parameters<typeof tx.execute>[0]) {
              const sql = typeof stmt === 'string' ? stmt : stmt.sql;
              if (
                sql.includes('UPDATE active_pomodoros') &&
                sql.includes('WHERE pomodoro_id = ? AND version = ?')
              ) {
                alwaysConflict += 1;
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

      const leaveExhausted = await leaveGroupPomodoro(
        failProxy,
        grp.pomodoro.pomodoro_id,
        'p2',
      );
      expect(alwaysConflict).toBe(3);
      expect(leaveExhausted).toEqual({ ok: false, reason: 'conflict' });
    });

    it('guarantees single winner when onWake races with stopPomodoro across multiple cycles/participants', async () => {
      const startMs = Date.UTC(2026, 2, 15, 10, 0, 0);
      const fake = createFakeClock(startMs);
      const { notifications } = createMockNotifications();
      const tm = createTimerManager({
        client: db,
        notifications,
        clock: fake.clock,
      });

      const grp = await createPomodoro(db, {
        guildId: 'g1',
        channelId: 'c1',
        hostUserId: 'host-r',
        mode: 'group',
        workMinutes: 25,
        shortBreakMinutes: 5,
        longBreakMinutes: 15,
        totalCycles: 2,
        nowMs: startMs,
      });
      if (!grp.ok) throw new Error('failed');
      await joinGroupPomodoro(db, grp.pomodoro.pomodoro_id, 'peer-r');
      const live = await getPomodoroById(db, grp.pomodoro.pomodoro_id);
      if (!live) throw new Error('missing');

      tm.registerTimer(live);
      fake.setNow(startMs + 25 * 60_000);

      await Promise.all([
        tm.onWake(),
        tm.stopPomodoro(live.pomodoro_id, startMs + 25 * 60_000),
        tm.stopPomodoro(live.pomodoro_id, startMs + 25 * 60_000),
      ]);

      // Each participant gets exactly 1 session (25m, xp_earned = 0), never 2
      const sessions = await db.execute(
        'SELECT user_id, duration_minutes, xp_earned FROM study_sessions ORDER BY user_id',
      );
      expect(sessions.rows).toHaveLength(2);
      expect(
        sessions.rows.map((r) => ({
          user_id: String(r.user_id),
          duration_minutes: Number(r.duration_minutes),
          xp_earned: Number(r.xp_earned),
        })),
      ).toEqual([
        { user_id: 'host-r', duration_minutes: 25, xp_earned: 0 },
        { user_id: 'peer-r', duration_minutes: 25, xp_earned: 0 },
      ]);

      expect((await getUser(db, 'host-r'))?.total_focus_minutes).toBe(25);
      expect((await getUser(db, 'peer-r'))?.total_focus_minutes).toBe(25);
      tm.stop();
    });
  });

  describe('2. Boundary & Timezone Probes', () => {
    it('enforces exact inclusive min/max Pomodoro bounds and rejects boundary-1 / boundary+1', async () => {
      const { notifications } = createMockNotifications();
      const rateLimiter = new SlidingWindowRateLimiter(() => 1_000_000);
      const timerManager = createTimerManager({ client: db, notifications });
      const deps: BotDeps = {
        db,
        timerManager,
        notifications,
        rateLimiter,
        now: () => 1_000_000,
      };

      // Exact minimums: 10m work, 1m short, 5m long, 1 cycle -> ACCEPTED
      const minModal = makeModalInteraction({
        customId: 'pomo:custom_modal:solo',
        userId: 'u-min',
        fields: {
          work_minutes: '10',
          short_break_minutes: '1',
          long_break_minutes: '5',
          total_cycles: '1',
          goal: 'a'.repeat(120),
        },
      });
      await handleInteractionCreate(minModal.interaction, deps);
      const minRow = await getPomodoroById(db, 1);
      expect(minRow).not.toBeNull();
      expect(minRow?.work_minutes).toBe(10);
      expect(minRow?.short_break_minutes).toBe(1);
      expect(minRow?.long_break_minutes).toBe(5);
      expect(minRow?.total_cycles).toBe(1);
      expect(minRow?.session_goal).toHaveLength(120);

      // Exact maximums: 120m work, 30m short, 60m long, 8 cycles -> ACCEPTED
      const maxModal = makeModalInteraction({
        customId: 'pomo:custom_modal:solo',
        userId: 'u-max',
        fields: {
          work_minutes: '120',
          short_break_minutes: '30',
          long_break_minutes: '60',
          total_cycles: '8',
          goal: '',
        },
      });
      await handleInteractionCreate(maxModal.interaction, deps);
      const maxRow = await getPomodoroById(db, 2);
      expect(maxRow).not.toBeNull();
      expect(maxRow?.work_minutes).toBe(120);
      expect(maxRow?.short_break_minutes).toBe(30);
      expect(maxRow?.long_break_minutes).toBe(60);
      expect(maxRow?.total_cycles).toBe(8);

      // Out-of-bounds: work=9, work=121, short=0, short=31, long=4, long=61, cycles=0, cycles=9, goal=121
      const invalidCases: Array<[string, Record<string, string>]> = [
        ['work=9', { work_minutes: '9', short_break_minutes: '5', long_break_minutes: '15', total_cycles: '4', goal: '' }],
        ['work=121', { work_minutes: '121', short_break_minutes: '5', long_break_minutes: '15', total_cycles: '4', goal: '' }],
        ['short=0', { work_minutes: '25', short_break_minutes: '0', long_break_minutes: '15', total_cycles: '4', goal: '' }],
        ['short=31', { work_minutes: '25', short_break_minutes: '31', long_break_minutes: '15', total_cycles: '4', goal: '' }],
        ['long=4', { work_minutes: '25', short_break_minutes: '5', long_break_minutes: '4', total_cycles: '4', goal: '' }],
        ['long=61', { work_minutes: '25', short_break_minutes: '5', long_break_minutes: '61', total_cycles: '4', goal: '' }],
        ['cycles=0', { work_minutes: '25', short_break_minutes: '5', long_break_minutes: '15', total_cycles: '0', goal: '' }],
        ['cycles=9', { work_minutes: '25', short_break_minutes: '5', long_break_minutes: '15', total_cycles: '9', goal: '' }],
        ['goal=121', { work_minutes: '25', short_break_minutes: '5', long_break_minutes: '15', total_cycles: '4', goal: 'x'.repeat(121) }],
      ];

      for (const [, fields] of invalidCases) {
        const bad = makeModalInteraction({
          customId: 'pomo:custom_modal:solo',
          userId: 'u-bad',
          fields,
        });
        await handleInteractionCreate(bad.interaction, deps);
        expect(bad.replies).toHaveLength(1);
        expect(bad.edits).toHaveLength(0);
      }

      timerManager.stop();
    });

    it('REGRESSION BUG 1: 120-char goal containing @everyone/@here should not crash createPomodoro CHECK constraint', async () => {
      const { notifications } = createMockNotifications();
      const rateLimiter = new SlidingWindowRateLimiter(() => 1_000_000);
      const timerManager = createTimerManager({ client: db, notifications });
      const deps: BotDeps = {
        db,
        timerManager,
        notifications,
        rateLimiter,
        now: () => 1_000_000,
      };

      const goal120WithMention = `@everyone ${'a'.repeat(110)}`;
      expect(goal120WithMention).toHaveLength(LIMITS.MAX_GOAL_LENGTH);

      const cmd = makeChatInteraction({
        commandName: 'pomodoro',
        subcommand: 'start',
        userId: 'u-goal-bug',
        strings: {
          mode: 'solo',
          preset: '25_5',
          goal: goal120WithMention,
        },
      });

      // Currently throws SQLITE_CONSTRAINT because sanitizeMentionText expands 120 -> 121 chars after length check
      await expect(handleChatInputCommand(cmd.interaction, deps)).resolves.toBeUndefined();
      const row = await getPomodoroById(db, 1);
      expect(row).not.toBeNull();
      expect(row?.session_goal?.length).toBeLessThanOrEqual(120);
      expect(row?.session_goal).not.toContain('@everyone');

      // Same bug exists in custom Pomodoro modal submission
      const modal = makeModalInteraction({
        customId: 'pomo:custom_modal:solo',
        userId: 'u-goal-modal-bug',
        fields: {
          work_minutes: '25',
          short_break_minutes: '5',
          long_break_minutes: '15',
          total_cycles: '4',
          goal: `@here ${'b'.repeat(114)}`,
        },
      });
      await expect(handleInteractionCreate(modal.interaction, deps)).resolves.toBeUndefined();
      const row2 = await getPomodoroById(db, 2);
      expect(row2).not.toBeNull();
      expect(row2?.session_goal?.length).toBeLessThanOrEqual(120);
      expect(row2?.session_goal).not.toContain('@here');

      timerManager.stop();
    });

    it('computes 02:00 local spillover grace accurately across America/New_York, Asia/Tokyo, and DST spring-forward', () => {
      // Asia/Tokyo is UTC+9 year-round.
      // 2026-03-15T16:59:00Z == 2026-03-16 01:59 JST -> minus 2h = 2026-03-15 23:59 JST -> '2026-03-15'
      expect(
        computeLocalDate(Date.UTC(2026, 2, 15, 16, 59, 0), 'Asia/Tokyo'),
      ).toBe('2026-03-15');
      // 2026-03-15T17:00:00Z == 2026-03-16 02:00 JST -> minus 2h = 2026-03-16 00:00 JST -> '2026-03-16'
      expect(
        computeLocalDate(Date.UTC(2026, 2, 15, 17, 0, 0), 'Asia/Tokyo'),
      ).toBe('2026-03-16');

      // America/New_York DST spring-forward on 2026-03-08 (EST UTC-5 -> EDT UTC-4 at 07:00Z)
      // 2026-03-08T06:59:00Z == 2026-03-08 01:59 EST -> before 02:00 local -> '2026-03-07'
      expect(
        computeLocalDate(Date.UTC(2026, 2, 8, 6, 59, 0), 'America/New_York'),
      ).toBe('2026-03-07');
      // 2026-03-08T07:00:00Z == 2026-03-08 03:00 EDT -> after 02:00 local -> '2026-03-08'
      expect(
        computeLocalDate(Date.UTC(2026, 2, 8, 7, 0, 0), 'America/New_York'),
      ).toBe('2026-03-08');
    });

    it('enforces exact 20 open task cap and <10m vs >=10m stop credit boundary', async () => {
      for (let i = 1; i <= 20; i++) {
        const res = await addTask(db, { userId: 'u-cap', title: `T${i}` });
        expect(res.ok).toBe(true);
      }
      expect(
        await addTask(db, { userId: 'u-cap', title: 'T21' }),
      ).toEqual({ ok: false, reason: 'task_cap_reached' });

      // 9m59s stopped -> 0m; 10m00s stopped -> 10m
      const startMs = Date.UTC(2026, 2, 15, 12, 0, 0);
      const fake = createFakeClock(startMs);
      const { notifications } = createMockNotifications();
      const tm = createTimerManager({
        client: db,
        notifications,
        clock: fake.clock,
      });

      const p9 = await createPomodoro(db, {
        guildId: 'g1',
        channelId: 'c1',
        hostUserId: 'u-9m',
        mode: 'solo',
        workMinutes: 25,
        shortBreakMinutes: 5,
        longBreakMinutes: 15,
        totalCycles: 1,
        nowMs: startMs,
      });
      if (!p9.ok) throw new Error('p9');
      const r9 = await tm.stopPomodoro(
        p9.pomodoro.pomodoro_id,
        startMs + 9 * 60_000 + 59_000,
      );
      expect(r9.creditedMinutes).toBe(0);

      const p10 = await createPomodoro(db, {
        guildId: 'g1',
        channelId: 'c1',
        hostUserId: 'u-10m',
        mode: 'solo',
        workMinutes: 25,
        shortBreakMinutes: 5,
        longBreakMinutes: 15,
        totalCycles: 1,
        nowMs: startMs,
      });
      if (!p10.ok) throw new Error('p10');
      const r10 = await tm.stopPomodoro(
        p10.pomodoro.pomodoro_id,
        startMs + 10 * 60_000,
      );
      expect(r10.creditedMinutes).toBe(10);
      expect((await getUser(db, 'u-10m'))?.total_xp).toBe(0);

      tm.stop();
    });
  });

  describe('3. Timer & VC Edge Probes', () => {
    it('applies 3-tier boot recovery exact boundary timestamps (15m, 15m+1ms, 2h, 2h+1ms)', async () => {
      const bootMs = Date.UTC(2026, 2, 15, 15, 0, 0);
      const fake = createFakeClock(bootMs);
      const { notifications } = createMockNotifications();
      const tm = createTimerManager({
        client: db,
        notifications,
        clock: fake.clock,
      });

      await ensureGuildSettings(db, 'g1');
      const insertOverdue = async (uid: string, overdueMs: number) => {
        await ensureUser(db, uid);
        const endsMs = bootMs - overdueMs;
        const startedMs = endsMs - 25 * 60_000;
        const res = await db.execute({
          sql: `INSERT INTO active_pomodoros (
                  guild_id, channel_id, host_user_id, mode, phase, status,
                  cycle_number, total_cycles, work_minutes, short_break_minutes, long_break_minutes,
                  started_at, ends_at, participants
                ) VALUES ('g1', 'c1', ?, 'solo', 'work', 'running', 1, 2, 25, 5, 15, ?, ?, ?)
                RETURNING pomodoro_id`,
          args: [
            uid,
            new Date(startedMs).toISOString(),
            new Date(endsMs).toISOString(),
            JSON.stringify([uid]),
          ],
        });
        return Number(res.rows[0].pomodoro_id);
      };

      const id15m = await insertOverdue('u-15m', TIMER_CONSTANTS.TIER1_OVERDUE_MS);
      const id15m1 = await insertOverdue('u-15m1', TIMER_CONSTANTS.TIER1_OVERDUE_MS + 1);
      const id2h = await insertOverdue('u-2h', TIMER_CONSTANTS.TIER2_OVERDUE_MS);
      const id2h1 = await insertOverdue('u-2h1', TIMER_CONSTANTS.TIER2_OVERDUE_MS + 1);

      const report = await tm.rehydrateOnBoot();
      expect(report).toEqual({
        rehydratedFuture: 0,
        tier1Recovered: 1,
        tier2Recovered: 2,
        tier3ExpiredStale: 1,
      });

      expect((await getPomodoroById(db, id15m))?.status).toBe('completed');
      expect((await getPomodoroById(db, id15m1))?.status).toBe('completed');
      expect((await getPomodoroById(db, id2h))?.status).toBe('completed');
      expect((await getPomodoroById(db, id2h1))?.status).toBe('expired_stale');

      expect((await getUser(db, 'u-15m'))?.total_focus_minutes).toBe(25);
      expect((await getUser(db, 'u-15m1'))?.total_focus_minutes).toBe(25);
      expect((await getUser(db, 'u-2h'))?.total_focus_minutes).toBe(25);
      expect((await getUser(db, 'u-2h1'))?.total_focus_minutes).toBe(0);

      tm.stop();
    });

    it('REGRESSION BUG 2: resuming a paused Pomodoro must close any open VC session opened while paused to prevent double-counting', async () => {
      let nowMs = Date.UTC(2026, 2, 15, 10, 0, 0);
      await upsertGuildSettings(db, 'guild-1', {
        study_vc_channel_ids: ['vc-study'],
        allow_vc_tracking: 1,
        pause_on_deafen: 1,
      });

      const { notifications } = createMockNotifications();
      const rateLimiter = new SlidingWindowRateLimiter(() => nowMs);
      const timerManager = createTimerManager({
        client: db,
        notifications,
        clock: {
          now: () => nowMs,
          setTimeout: globalThis.setTimeout.bind(globalThis),
          clearTimeout: globalThis.clearTimeout.bind(globalThis),
        },
      });
      const vcTracker = createVcTracker({ client: db, now: () => nowMs });

      const deps: BotDeps = {
        db,
        timerManager,
        notifications,
        rateLimiter,
        now: () => nowMs,
      };

      const pomo = await createPomodoro(db, {
        guildId: 'guild-1',
        channelId: 'ch-1',
        hostUserId: 'u-dbl',
        mode: 'solo',
        workMinutes: 25,
        shortBreakMinutes: 5,
        longBreakMinutes: 15,
        totalCycles: 1,
        nowMs,
      });
      if (!pomo.ok) throw new Error('pomo');
      timerManager.registerTimer(pomo.pomodoro);

      // Pause Pomodoro at t=+5m
      nowMs += 5 * 60_000;
      const pauseBtn = makeButtonInteraction({
        customId: `pomo:pause:${pomo.pomodoro.pomodoro_id}`,
        userId: 'u-dbl',
      });
      await handleInteractionCreate(pauseBtn.interaction, deps);

      // While paused, user joins tracked VC -> open VC session starts
      const vcState: VcVoiceState = {
        guildId: 'guild-1',
        userId: 'u-dbl',
        username: 'udbl',
        displayName: 'UDbl',
        isBot: false,
        channelId: 'vc-study',
        channelType: GUILD_VOICE_CHANNEL_TYPE,
        afkChannelId: 'vc-afk',
        selfDeaf: false,
        serverDeaf: false,
        selfMute: true,
        suppress: false,
      };
      await vcTracker.handleVoiceStateUpdate(null, vcState);
      expect(await getOpenVcSession(db, 'u-dbl', 'guild-1')).not.toBeNull();

      // User resumes Pomodoro -> open VC session MUST be closed to prevent double-counting!
      nowMs += 3_000;
      const resumeBtn = makeButtonInteraction({
        customId: `pomo:pause:${pomo.pomodoro.pomodoro_id}`,
        userId: 'u-dbl',
      });
      await handleInteractionCreate(resumeBtn.interaction, deps);

      expect(await getOpenVcSession(db, 'u-dbl', 'guild-1')).toBeNull();
      timerManager.stop();
    });

    it('handles VC boundary rules: afk_channel_id, GuildStageVoice (13), 16h cap in 2-sweep GUILD_CREATE', async () => {
      const nowMs = Date.UTC(2026, 2, 15, 18, 0, 0);
      await upsertGuildSettings(db, 'g-vc', {
        study_vc_channel_ids: ['vc-study', 'vc-afk', 'vc-stage'],
        allow_vc_tracking: 1,
        pause_on_deafen: 1,
      });

      const tracker = createVcTracker({ client: db, now: () => nowMs });

      // Exact 16h is kept; 16h + 1ms is closed at 30m and re-adopted
      await openVcSession(db, {
        userId: 'u-exact-16h',
        guildId: 'g-vc',
        channelId: 'vc-study',
        startedAt: new Date(nowMs - TIMER_CONSTANTS.MAX_VC_OPEN_AGE_MS).toISOString(),
      });
      await openVcSession(db, {
        userId: 'u-over-16h',
        guildId: 'g-vc',
        channelId: 'vc-study',
        startedAt: new Date(nowMs - TIMER_CONSTANTS.MAX_VC_OPEN_AGE_MS - 1).toISOString(),
      });

      const res = await tracker.reconcileGuildOnCreate('g-vc', [
        {
          guildId: 'g-vc',
          userId: 'u-exact-16h',
          username: 'e',
          displayName: 'E',
          isBot: false,
          channelId: 'vc-study',
          channelType: GUILD_VOICE_CHANNEL_TYPE,
          afkChannelId: 'vc-afk',
          selfDeaf: false,
          serverDeaf: false,
          selfMute: true,
          suppress: false,
        },
        {
          guildId: 'g-vc',
          userId: 'u-over-16h',
          username: 'o',
          displayName: 'O',
          isBot: false,
          channelId: 'vc-study',
          channelType: GUILD_VOICE_CHANNEL_TYPE,
          afkChannelId: 'vc-afk',
          selfDeaf: false,
          serverDeaf: false,
          selfMute: false,
          suppress: false,
        },
        {
          guildId: 'g-vc',
          userId: 'u-afk',
          username: 'a',
          displayName: 'A',
          isBot: false,
          channelId: 'vc-afk',
          channelType: GUILD_VOICE_CHANNEL_TYPE,
          afkChannelId: 'vc-afk',
          selfDeaf: false,
          serverDeaf: false,
          selfMute: false,
          suppress: false,
        },
        {
          guildId: 'g-vc',
          userId: 'u-stage',
          username: 's',
          displayName: 'S',
          isBot: false,
          channelId: 'vc-stage',
          channelType: GUILD_STAGE_VOICE_CHANNEL_TYPE,
          afkChannelId: 'vc-afk',
          selfDeaf: false,
          serverDeaf: false,
          selfMute: false,
          suppress: false,
        },
      ]);

      expect(res).toEqual({ closed: 1, kept: 1, adopted: 1 });
      expect((await getUser(db, 'u-over-16h'))?.total_focus_minutes).toBe(30);
      expect(await getOpenVcSession(db, 'u-afk', 'g-vc')).toBeNull();
      expect(await getOpenVcSession(db, 'u-stage', 'g-vc')).toBeNull();
    });
  });

  describe('4. Security & HTTP Probes', () => {
    let activeServer: HealthServer | null = null;

    afterEach(async () => {
      if (activeServer) {
        await activeServer.stop();
        activeServer = null;
      }
    });

    it('validates .env.example empty strings and rejects invalid PORT/URLs', () => {
      const cfg = loadEnv({
        DISCORD_TOKEN: 'tok',
        DISCORD_CLIENT_ID: 'cid',
        DISCORD_GUILD_ID: '',
        TURSO_DATABASE_URL: 'libsql://example.turso.io',
        TURSO_AUTH_TOKEN: '',
        AXIOM_TOKEN: '',
        AXIOM_DATASET: '',
        HEALTH_SECRET: '',
        HEALTHCHECK_PING_URL: '',
        PORT: '   ',
        NODE_ENV: '',
        LOG_LEVEL: '',
      });

      expect(cfg.PORT).toBe(10000);
      expect(cfg.HEALTHCHECK_PING_URL).toBeUndefined();
      expect(cfg.HEALTH_SECRET).toBeUndefined();

      expect(() =>
        loadEnv({
          DISCORD_TOKEN: 'tok',
          DISCORD_CLIENT_ID: 'cid',
          TURSO_DATABASE_URL: ':memory:',
          PORT: '0',
        }),
      ).toThrow();

      expect(() =>
        loadEnv({
          DISCORD_TOKEN: 'tok',
          DISCORD_CLIENT_ID: 'cid',
          TURSO_DATABASE_URL: ':memory:',
          HEALTHCHECK_PING_URL: 'not-a-valid-url',
        }),
      ).toThrow();
    });

    it('enforces exact GET /health boundaries (<=60s vs >60s, dbFailures 2 vs 3) and timing-safe bearer auth', async () => {
      let gatewayReady = false;
      let disconnectedMs = 60_000;
      let dbFailures = 2;
      const pingDbMock = vi.fn().mockResolvedValue(true);

      activeServer = createHealthServer({
        port: 0,
        healthSecret: 'TopSecret-Token-123',
        isGatewayReady: () => gatewayReady,
        getGatewayDisconnectedMs: () => disconnectedMs,
        getConsecutiveDbFailures: () => dbFailures,
        getActiveTimersCount: () => 0,
        pingDb: pingDbMock,
      });
      await activeServer.start();
      const base = `http://127.0.0.1:${activeServer.getPort()}`;

      // Boundary: disconnectedMs === 60_000 && dbFailures === 2 -> 200
      expect((await fetch(`${base}/health`)).status).toBe(200);

      // Boundary: disconnectedMs === 60_001 -> 503
      disconnectedMs = 60_001;
      expect((await fetch(`${base}/health`)).status).toBe(503);

      // Boundary: gatewayReady true, dbFailures === 2 -> 200; dbFailures === 3 -> 503
      gatewayReady = true;
      disconnectedMs = 0;
      dbFailures = 2;
      expect((await fetch(`${base}/health`)).status).toBe(200);
      dbFailures = 3;
      expect((await fetch(`${base}/health`)).status).toBe(503);
      expect(pingDbMock).not.toHaveBeenCalled();

      // Exact bearer auth checks
      const rejectedHeaders = [
        undefined,
        'bearer TopSecret-Token-123',
        'Basic TopSecret-Token-123',
        'Bearer TopSecret-Token-12',
        'Bearer TopSecret-Token-1234',
        'Bearer TopSecret-Token-124',
        'Bearer  TopSecret-Token-123',
      ];

      for (const auth of rejectedHeaders) {
        const res = await fetch(`${base}/health/deep`, {
          headers: auth ? { Authorization: auth } : {},
        });
        expect(res.status).toBe(401);
      }
      expect(pingDbMock).not.toHaveBeenCalled();

      const okRes = await fetch(`${base}/health/deep`, {
        headers: { Authorization: 'Bearer TopSecret-Token-123' },
      });
      expect(okRes.status).toBe(200);
      expect(pingDbMock).toHaveBeenCalledTimes(1);
    });

    it('tracks consecutiveDbFailures cleanly in withDbRetry and pingDb', async () => {
      const fakeBrokenClient = {
        execute: vi.fn().mockRejectedValue(new Error('network error')),
      } as unknown as Client;

      expect(getConsecutiveDbFailures()).toBe(0);
      await expect(
        withDbRetry(() => fakeBrokenClient.execute('SELECT 1')),
      ).rejects.toThrow('network error');
      expect(getConsecutiveDbFailures()).toBe(1);

      expect(await pingDb(fakeBrokenClient)).toBe(false);
      expect(getConsecutiveDbFailures()).toBe(2);

      // Constraint errors do NOT retry and do NOT increment consecutiveDbFailures
      await expect(
        withDbRetry(() =>
          db.execute("INSERT INTO tasks (user_id, title) VALUES ('missing', 'x')"),
        ),
      ).rejects.toThrow();
      expect(getConsecutiveDbFailures()).toBe(2);

      expect(await pingDb(db)).toBe(true);
      expect(getConsecutiveDbFailures()).toBe(0);
    });

    it('sanitizes mixed-case @everyone, @here, and multiple role mentions <@&...>', () => {
      const raw = 'Focus @EVERYONE @HeRe <@&123456> and <@&999999999999999999>';
      const clean = sanitizeMentionText(raw);
      expect(clean).not.toMatch(/@everyone/i);
      expect(clean).not.toMatch(/@here/i);
      expect(clean).not.toMatch(/<@&\d+>/);
      expect(clean).toBe('Focus @\u200bEVERYONE @\u200bHeRe @[role] and @[role]');
    });
  });

  describe('5. Fresh Gate 2 Challenger Audits & Regression Probes', () => {
    it('REGRESSION BUG 3: VcTracker serializes concurrent VOICE_STATE_UPDATE bursts so rapid join+leave/deafen never leaves ghost open VC sessions', async () => {
      await upsertGuildSettings(db, 'g-race', {
        study_vc_channel_ids: ['vc-study'],
        allow_vc_tracking: 1,
        pause_on_deafen: 1,
      });

      const nowMs = Date.UTC(2026, 2, 15, 10, 0, 0);
      const tracker = createVcTracker({ client: db, now: () => nowMs });

      const joinState: VcVoiceState = {
        guildId: 'g-race',
        userId: 'u-vc-race-1',
        username: 'u1',
        displayName: 'U1',
        isBot: false,
        channelId: 'vc-study',
        channelType: GUILD_VOICE_CHANNEL_TYPE,
        afkChannelId: null,
        selfDeaf: false,
        serverDeaf: false,
        selfMute: false,
        suppress: false,
      };
      const leaveState: VcVoiceState = {
        ...joinState,
        channelId: null,
        channelType: null,
      };

      // Simulate un-awaited Discord VoiceStateUpdate events: join followed immediately by leave
      await Promise.all([
        tracker.handleVoiceStateUpdate(null, joinState),
        tracker.handleVoiceStateUpdate(joinState, leaveState),
      ]);
      expect(await getOpenVcSession(db, 'u-vc-race-1', 'g-race')).toBeNull();

      // Simulate join followed immediately by selfDeaf: true
      const joinState2: VcVoiceState = { ...joinState, userId: 'u-vc-race-2' };
      const deafState2: VcVoiceState = { ...joinState2, selfDeaf: true };
      await Promise.all([
        tracker.handleVoiceStateUpdate(null, joinState2),
        tracker.handleVoiceStateUpdate(joinState2, deafState2),
      ]);
      expect(await getOpenVcSession(db, 'u-vc-race-2', 'g-race')).toBeNull();
    });

    it('REGRESSION BUG 4: createLogger Axiom shipper redacts nested token/authorization fields and enforces 200-item queue cap & 25-item batching', async () => {
      const batches: Array<Array<Record<string, unknown>>> = [];
      const logger = createLogger({
        level: 'info',
        axiomToken: 'secret-axiom-token',
        axiomDataset: 'study-bot-logs',
        fetchImpl: async (_url, init) => {
          batches.push(JSON.parse(String(init?.body)) as Array<Record<string, unknown>>);
          return new Response('', { status: 200 });
        },
      });

      logger.error(
        {
          token: 'top-secret',
          req: { headers: { authorization: 'Bearer super-secret' } },
          nested: { authToken: 'nested-secret' },
        },
        'Redaction check',
      );
      await logger.flush();

      expect(batches).toHaveLength(1);
      const shipped = batches[0][0];
      expect(shipped.token).toBe('[REDACTED]');
      expect(
        (shipped.req as { headers: { authorization: string } }).headers.authorization,
      ).toBe('[REDACTED]');
      expect((shipped.nested as { authToken: string }).authToken).toBe('[REDACTED]');

      // Overflow cap (200) & batch size (25)
      batches.length = 0;
      for (let i = 0; i < 230; i++) {
        logger.warn({ idx: i }, `overflow-${i}`);
      }
      await logger.stop();

      const totalShipped = batches.reduce((acc, b) => acc + b.length, 0);
      expect(totalShipped).toBe(200);
      expect(batches.every((b) => b.length <= 25)).toBe(true);
      expect(batches[0][0].idx).toBe(30);
      expect(batches.at(-1)?.at(-1)?.idx).toBe(229);
    });

    it('covers /pomodoro omitted preset + status, /todo clear, /stats periods, and /settings autocomplete edge cases', async () => {
      const nowMs = Date.UTC(2026, 2, 15, 14, 0, 0);
      await upsertGuildSettings(db, 'guild-1', {
        default_work_min: 40,
        default_short_break_min: 8,
        default_long_break_min: 20,
      });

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

      // Omitted preset uses guild_settings defaults
      const startDefault = makeChatInteraction({
        commandName: 'pomodoro',
        subcommand: 'start',
      });
      await handleChatInputCommand(startDefault.interaction, deps);
      const pomo = await getPomodoroById(db, 1);
      expect(pomo?.work_minutes).toBe(40);
      expect(pomo?.short_break_minutes).toBe(8);
      expect(pomo?.long_break_minutes).toBe(20);

      // /pomodoro status running -> paused
      const statusRun = makeChatInteraction({
        commandName: 'pomodoro',
        subcommand: 'status',
      });
      await handleChatInputCommand(statusRun.interaction, deps);
      const runFields = (
        statusRun.edits[0] as { embeds: Array<{ toJSON: () => { fields: Array<{ value: string }> } }> }
      ).embeds[0].toJSON().fields;
      expect(runFields[0].value).toBe('Running');

      await pausePomodoro(db, 1, nowMs + 60_000);
      const statusPaused = makeChatInteraction({
        commandName: 'pomodoro',
        subcommand: 'status',
      });
      await handleChatInputCommand(statusPaused.interaction, deps);
      const pausedFields = (
        statusPaused.edits[0] as { embeds: Array<{ toJSON: () => { fields: Array<{ value: string }> } }> }
      ).embeds[0].toJSON().fields;
      expect(pausedFields[0].value).toBe('Paused');

      // /todo add 200-char @everyone title must not crash DB CHECK constraint, and /todo clear works for completed & all
      const longTitle = `@everyone ${'x'.repeat(190)}`;
      expect(longTitle).toHaveLength(200);
      const addLong = makeChatInteraction({
        commandName: 'todo',
        subcommand: 'add',
        strings: { title: longTitle },
      });
      await expect(handleChatInputCommand(addLong.interaction, deps)).resolves.toBeUndefined();

      await addTask(db, { userId: 'user-1', title: 'Done task' });
      await addTask(db, { userId: 'user-1', title: 'Open task' });
      await db.execute("UPDATE tasks SET is_completed = 1 WHERE title = 'Done task'");

      const clearCompleted = makeChatInteraction({
        commandName: 'todo',
        subcommand: 'clear',
        strings: { scope: 'completed' },
      });
      await handleChatInputCommand(clearCompleted.interaction, deps);
      expect((clearCompleted.edits[0] as { content: string }).content).toContain('1');

      const clearAll = makeChatInteraction({
        commandName: 'todo',
        subcommand: 'clear',
        strings: { scope: 'all' },
      });
      await handleChatInputCommand(clearAll.interaction, deps);
      expect((clearAll.edits[0] as { content: string }).content).toContain('1');

      // /stats period variants
      for (const [period, expectedField] of [
        ['today', 'Today'],
        ['7d', 'Last 7 Days'],
        ['all', 'All-Time'],
      ] as const) {
        const st = makeChatInteraction({
          commandName: 'stats',
          strings: { period },
        });
        await handleChatInputCommand(st.interaction, deps);
        const names = (
          st.edits[0] as { embeds: Array<{ toJSON: () => { fields: Array<{ name: string }> } }> }
        ).embeds[0]
          .toJSON()
          .fields.map((f) => f.name);
        expect(names).toContain(expectedField);
        expect(names).toHaveLength(3);
      }

      // /settings autocomplete empty query & non-timezone field
      const autoResponses: Array<Array<{ name: string; value: string }>> = [];
      await handleAutocomplete({
        commandName: 'settings',
        options: { getFocused: () => ({ name: 'timezone', value: '' }) },
        respond: vi.fn(async (choices) => {
          autoResponses.push(choices);
        }),
      } as unknown as AutocompleteInteraction);
      expect(autoResponses[0]).toHaveLength(25);

      await handleAutocomplete({
        commandName: 'settings',
        options: { getFocused: () => ({ name: 'other', value: 'x' }) },
        respond: vi.fn(async (choices) => {
          autoResponses.push(choices);
        }),
      } as unknown as AutocompleteInteraction);
      expect(autoResponses[1]).toEqual([]);

      timerManager.stop();
    });

    it('verifies Discord client intents/allowedMentions, global deployCommands, HealthcheckHeartbeat, guildCreate error resilience, and schema packaging', async () => {
      const discordClient = createDiscordClient();
      expect(discordClient.options.intents.toArray().sort()).toEqual([
        'GuildVoiceStates',
        'Guilds',
      ]);
      expect(
        discordClient.options.intents.has(GatewayIntentBits.GuildMembers),
      ).toBe(false);
      expect(discordClient.options.allowedMentions).toEqual({ parse: [] });
      discordClient.destroy();

      const putMock = vi.fn().mockResolvedValue(undefined);
      const deployRes = await deployCommands(
        { DISCORD_TOKEN: 't', DISCORD_CLIENT_ID: 'cid-global' },
        { put: putMock },
      );
      expect(deployRes).toEqual({ scope: 'global', count: 6 });
      expect(putMock).toHaveBeenCalledWith(
        Routes.applicationCommands('cid-global'),
        expect.objectContaining({
          body: expect.arrayContaining([
            expect.objectContaining({ name: 'leaderboard', dm_permission: false }),
          ]),
        }),
      );

      let healthy = true;
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(new Response('OK', { status: 200 }))
        .mockResolvedValueOnce(new Response('ERR', { status: 500 }))
        .mockRejectedValueOnce(new Error('network timeout'));
      const hb = new HealthcheckHeartbeat({
        pingUrl: 'https://hc-ping.com/test',
        isHealthy: () => healthy,
        fetchImpl: fetchMock as unknown as typeof fetch,
      });
      expect(await hb.pingOnce()).toBe(true);
      expect(await hb.pingOnce()).toBe(false);
      expect(await hb.pingOnce()).toBe(false);
      healthy = false;
      expect(await hb.pingOnce()).toBe(false);
      expect(fetchMock).toHaveBeenCalledTimes(3);

      // handleGuildCreateEvent logs error cleanly without throwing on DB failure
      const brokenDb = createDbClient(':memory:');
      const brokenTracker = createVcTracker({ client: brokenDb });
      const errLog = vi.fn();
      await expect(
        handleGuildCreateEvent(
          {
            id: 'g-broken',
            afkChannelId: null,
            voiceStates: { cache: new Map() },
          } as unknown as Guild,
          brokenTracker,
          {
            error: errLog,
            warn: vi.fn(),
            info: vi.fn(),
            debug: vi.fn(),
            trace: vi.fn(),
            fatal: vi.fn(),
            flush: async () => {},
            stop: async () => {},
          },
        ),
      ).resolves.toBeUndefined();
      expect(errLog).toHaveBeenCalledTimes(1);
      brokenDb.close();

      if (existsSync('dist/db/schema.sql')) {
        expect(readFileSync('dist/db/schema.sql', 'utf8')).toBe(
          readFileSync('src/db/schema.sql', 'utf8'),
        );
      }
    });
  });
});
