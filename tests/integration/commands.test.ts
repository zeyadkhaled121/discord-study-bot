import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Client as DbClient } from '@libsql/client';
import {
  ChannelType,
  MessageFlags,
  PermissionFlagsBits,
  PermissionsBitField,
  Routes,
  type AutocompleteInteraction,
  type ChatInputCommandInteraction,
} from 'discord.js';
import { createDbClient, initSchema } from '../../src/db/client.js';
import {
  ensureGuildSettings,
  getGuildSettings,
} from '../../src/db/repositories/guildRepo.js';
import {
  createPomodoro,
  getPomodoroById,
} from '../../src/db/repositories/pomodoroRepo.js';
import {
  getOpenVcSession,
  openVcSession,
  recordCompletedSessionIdempotent,
} from '../../src/db/repositories/sessionRepo.js';
import { getOrInitStreak } from '../../src/db/repositories/streakRepo.js';
import { addTask, listTasks } from '../../src/db/repositories/taskRepo.js';
import { ensureUser, getUser } from '../../src/db/repositories/userRepo.js';
import {
  handleAutocomplete,
  handleChatInputCommand,
  type BotDeps,
} from '../../src/discord/commands/index.js';
import {
  buildCommandPayloads,
  deployCommands,
} from '../../src/discord/deployCommands.js';
import {
  createNotificationService,
  type DiscordRestAdapter,
} from '../../src/services/notificationService.js';
import { createNudgeService } from '../../src/services/nudgeService.js';
import { createProgressionService } from '../../src/services/progressionService.js';
import { SlidingWindowRateLimiter } from '../../src/services/rateLimiter.js';
import { createTimerManager } from '../../src/services/timerManager.js';
import { createVcTracker } from '../../src/services/vcTracker.js';

interface MockCommandOptions {
  commandName: string;
  subcommand?: string | null;
  guildId?: string | null;
  channelId?: string | null;
  channelType?: ChannelType;
  userId?: string;
  username?: string;
  displayName?: string;
  admin?: boolean;
  manageGuild?: boolean;
  strings?: Record<string, string | null>;
  integers?: Record<string, number | null>;
  booleans?: Record<string, boolean | null>;
  channels?: Record<string, { id: string; type: ChannelType } | null>;
  replyMessageId?: string;
}

function createMockChatInteraction(opts: MockCommandOptions) {
  const replies: unknown[] = [];
  const edits: unknown[] = [];
  const modals: unknown[] = [];
  let deferred = false;
  let replied = false;
  const replyMessageId = opts.replyMessageId ?? 'msg-1001';

  const perms = new PermissionsBitField();
  if (opts.admin) {
    perms.add(PermissionFlagsBits.Administrator);
  }
  if (opts.manageGuild) {
    perms.add(PermissionFlagsBits.ManageGuild);
  }

  const interaction = {
    id: 'int-1',
    type: 2,
    commandName: opts.commandName,
    guildId: opts.guildId === undefined ? 'guild-1' : opts.guildId,
    channelId: opts.channelId === undefined ? 'ch-1' : opts.channelId,
    channel:
      opts.channelType !== undefined ? { type: opts.channelType } : { type: ChannelType.GuildText },
    user: {
      id: opts.userId ?? 'user-1',
      username: opts.username ?? 'alice',
      globalName: opts.displayName ?? 'Alice',
    },
    member: {
      displayName: opts.displayName ?? 'Alice',
    },
    memberPermissions: perms,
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
      getBoolean: (name: string) =>
        opts.booleans && name in opts.booleans ? opts.booleans[name] : null,
      getChannel: (name: string) =>
        opts.channels && name in opts.channels ? opts.channels[name] : null,
    },
    deferReply: vi.fn(async (payload?: unknown) => {
      deferred = true;
      replies.push({ deferred: true, payload });
    }),
    reply: vi.fn(async (payload: unknown) => {
      replied = true;
      replies.push(payload);
      return { id: replyMessageId };
    }),
    editReply: vi.fn(async (payload: unknown) => {
      replied = true;
      edits.push(payload);
      return { id: replyMessageId };
    }),
    followUp: vi.fn(async (payload: unknown) => {
      replies.push(payload);
      return { id: replyMessageId };
    }),
    showModal: vi.fn(async (modal: unknown) => {
      modals.push(modal);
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
    modals,
    deferReplyMock: interaction.deferReply,
    replyMock: interaction.reply,
    editReplyMock: interaction.editReply,
    showModalMock: interaction.showModal,
  };
}

function createMockAutocomplete(
  commandName: string,
  focusedName: string,
  focusedValue: string,
) {
  const responses: Array<Array<{ name: string; value: string }>> = [];
  const interaction = {
    id: 'auto-1',
    commandName,
    options: {
      getFocused: () => ({ name: focusedName, value: focusedValue }),
    },
    respond: vi.fn(async (choices: Array<{ name: string; value: string }>) => {
      responses.push(choices);
    }),
    isAutocomplete: () => true,
  };
  return {
    interaction: interaction as unknown as AutocompleteInteraction,
    responses,
  };
}

describe('Discord Slash Commands Integration', () => {
  let db: DbClient;
  let nowMs: number;
  let sendDm: ReturnType<typeof vi.fn>;
  let sendChannelMessage: ReturnType<typeof vi.fn>;
  let editChannelMessage: ReturnType<typeof vi.fn>;
  let deps: BotDeps;

  beforeEach(async () => {
    vi.useFakeTimers();
    nowMs = Date.UTC(2026, 2, 15, 14, 0, 0);
    db = createDbClient(':memory:');
    await initSchema(db);

    sendDm = vi.fn().mockResolvedValue(undefined);
    sendChannelMessage = vi.fn().mockResolvedValue(undefined);
    editChannelMessage = vi.fn().mockResolvedValue(undefined);

    const adapter: DiscordRestAdapter = {
      sendDm,
      sendChannelMessage,
      editChannelMessage,
    };

    const notifications = createNotificationService({ adapter });
    const progression = createProgressionService();
    const nudges = createNudgeService();
    const rateLimiter = new SlidingWindowRateLimiter(() => nowMs);
    const timerManager = createTimerManager({
      client: db,
      notifications,
      progression,
      nudges,
      clock: {
        now: () => nowMs,
        setTimeout: globalThis.setTimeout.bind(globalThis),
        clearTimeout: globalThis.clearTimeout.bind(globalThis),
      },
    });
    const vcTracker = createVcTracker({
      client: db,
      now: () => nowMs,
      notifications,
      progression,
      nudges,
    });

    deps = {
      db,
      timerManager,
      notifications,
      rateLimiter,
      vcTracker,
      progression,
      nudges,
      now: () => nowMs,
    };
  });

  afterEach(() => {
    deps.vcTracker?.stop();
    deps.timerManager.stop();
    deps.rateLimiter.stopAutoPrune();
    db.close();
    vi.useRealTimers();
  });

  describe('/pomodoro', () => {
    it('rejects DM usage and GuildAnnouncement channels (20022)', async () => {
      const dmMock = createMockChatInteraction({
        commandName: 'pomodoro',
        subcommand: 'start',
        guildId: null,
      });
      await handleChatInputCommand(dmMock.interaction, deps);
      expect(dmMock.replyMock).toHaveBeenCalledWith(
        expect.objectContaining({ flags: MessageFlags.Ephemeral }),
      );

      const annMock = createMockChatInteraction({
        commandName: 'pomodoro',
        subcommand: 'start',
        channelType: ChannelType.GuildAnnouncement,
      });
      await handleChatInputCommand(annMock.interaction, deps);
      expect(annMock.replyMock).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining('20022'),
          flags: MessageFlags.Ephemeral,
        }),
      );
    });

    it('starts solo preset ephemerally without saving message_id and closes open VC session', async () => {
      await openVcSession(db, {
        userId: 'user-1',
        guildId: 'guild-1',
        channelId: 'vc-1',
        startedAt: new Date(nowMs - 15 * 60_000).toISOString(),
        username: 'alice',
        displayName: 'Alice',
      });

      const mock = createMockChatInteraction({
        commandName: 'pomodoro',
        subcommand: 'start',
        strings: { mode: 'solo', preset: '50_10', goal: 'Review @everyone notes' },
      });

      await handleChatInputCommand(mock.interaction, deps);

      expect(mock.deferReplyMock).toHaveBeenCalledWith({
        flags: MessageFlags.Ephemeral,
      });
      expect(mock.edits).toHaveLength(1);
      const editPayload = mock.edits[0] as {
        embeds: Array<{ toJSON: () => { description?: string } }>;
        components: unknown[];
      };
      expect(editPayload.embeds[0].toJSON().description).toContain('@\u200beveryone');
      expect(editPayload.components).toHaveLength(1);

      const row = await getPomodoroById(db, 1);
      expect(row).not.toBeNull();
      expect(row?.mode).toBe('solo');
      expect(row?.work_minutes).toBe(50);
      expect(row?.short_break_minutes).toBe(10);
      expect(row?.message_id).toBeNull();
      expect(deps.timerManager.getActiveCount()).toBe(1);

      // VC session closed so there is no double-counting, awarding Phase 2 XP
      const openVc = await getOpenVcSession(db, 'user-1', 'guild-1');
      expect(openVc).toBeNull();
      const user = await getUser(db, 'user-1');
      expect(user?.total_focus_minutes).toBe(15);
      expect(user?.total_xp).toBe(15);
    });

    it('starts group preset publicly, saves message_id, and enforces single-active-Pomodoro', async () => {
      const groupStart = createMockChatInteraction({
        commandName: 'pomodoro',
        subcommand: 'start',
        strings: { mode: 'group', preset: '25_5' },
        replyMessageId: 'msg-group-99',
      });

      await handleChatInputCommand(groupStart.interaction, deps);
      expect(groupStart.deferReplyMock).toHaveBeenCalledWith(undefined);

      const row = await getPomodoroById(db, 1);
      expect(row?.mode).toBe('group');
      expect(row?.message_id).toBe('msg-group-99');

      // Same user cannot start a solo timer while already in group timer
      nowMs += 31_000;
      const secondStart = createMockChatInteraction({
        commandName: 'pomodoro',
        subcommand: 'start',
        strings: { mode: 'solo', preset: '25_5' },
      });
      await handleChatInputCommand(secondStart.interaction, deps);
      expect((secondStart.edits[0] as { content: string }).content).toContain(
        'already have an active Pomodoro',
      );
    });

    it('opens custom modal immediately without deferReply and pre-fills goal', async () => {
      const customMock = createMockChatInteraction({
        commandName: 'pomodoro',
        subcommand: 'start',
        strings: { mode: 'group', preset: 'custom', goal: 'Organic Chem' },
      });

      await handleChatInputCommand(customMock.interaction, deps);

      expect(customMock.deferReplyMock).not.toHaveBeenCalled();
      expect(customMock.showModalMock).toHaveBeenCalledTimes(1);

      const modalJson = (customMock.modals[0] as { toJSON: () => Record<string, unknown> }).toJSON();
      expect(modalJson.custom_id).toBe('pomo:custom_modal:group');
      expect((modalJson.custom_id as string).length).toBeLessThanOrEqual(100);
      const components = modalJson.components as Array<{
        components: Array<{ custom_id: string; value?: string }>;
      }>;
      expect(components).toHaveLength(5);
      expect(components[4].components[0].custom_id).toBe('goal');
      expect(components[4].components[0].value).toBe('Organic Chem');
    });

    it('rejects /pomodoro join on solo timers and allows joining group timers with debounced embed update', async () => {
      await createPomodoro(db, {
        guildId: 'guild-1',
        channelId: 'ch-1',
        hostUserId: 'host-1',
        mode: 'solo',
        workMinutes: 25,
        shortBreakMinutes: 5,
        longBreakMinutes: 15,
        totalCycles: 4,
        nowMs,
      });

      const joinSolo = createMockChatInteraction({
        commandName: 'pomodoro',
        subcommand: 'join',
        userId: 'user-2',
        integers: { pomodoro_id: 1 },
      });
      await handleChatInputCommand(joinSolo.interaction, deps);
      expect((joinSolo.edits[0] as { content: string }).content).toContain(
        'solo',
      );

      // Now create a group lobby in ch-2
      const groupStart = createMockChatInteraction({
        commandName: 'pomodoro',
        subcommand: 'start',
        channelId: 'ch-2',
        userId: 'host-2',
        strings: { mode: 'group', preset: '90_20' },
        replyMessageId: 'msg-lobby-2',
      });
      await handleChatInputCommand(groupStart.interaction, deps);

      const joinGroup = createMockChatInteraction({
        commandName: 'pomodoro',
        subcommand: 'join',
        channelId: 'ch-2',
        userId: 'user-3',
      });
      await handleChatInputCommand(joinGroup.interaction, deps);
      expect((joinGroup.edits[0] as { content: string }).content).toContain(
        'Joined Group Pomodoro',
      );

      await vi.advanceTimersByTimeAsync(1_500);
      expect(editChannelMessage).toHaveBeenCalledTimes(1);
    });

    it('enforces host or guild-admin validation on /pomodoro stop and credits >=10m with Phase 2 XP', async () => {
      const start = createMockChatInteraction({
        commandName: 'pomodoro',
        subcommand: 'start',
        channelId: 'ch-1',
        userId: 'host-1',
        strings: { mode: 'group', preset: '25_5' },
        replyMessageId: 'msg-lobby-stop',
      });
      await handleChatInputCommand(start.interaction, deps);

      // Non-host, non-admin cannot stop
      const strangerStop = createMockChatInteraction({
        commandName: 'pomodoro',
        subcommand: 'stop',
        channelId: 'ch-1',
        userId: 'stranger-1',
      });
      await handleChatInputCommand(strangerStop.interaction, deps);
      expect((strangerStop.edits[0] as { content: string }).content).toContain(
        'Only the session host or a server administrator',
      );

      // Advance 12 minutes; guild admin stops channel's group Pomodoro
      nowMs += 12 * 60_000;
      const adminStop = createMockChatInteraction({
        commandName: 'pomodoro',
        subcommand: 'stop',
        channelId: 'ch-1',
        userId: 'admin-1',
        admin: true,
      });
      await handleChatInputCommand(adminStop.interaction, deps);
      const stopContent = (adminStop.edits[0] as { content: string }).content;
      expect(stopContent).toContain('12m');
      expect(stopContent).toContain('12 XP');

      const sessions = await db.execute({
        sql: 'SELECT duration_minutes, xp_earned FROM study_sessions WHERE user_id = ?',
        args: ['host-1'],
      });
      expect(sessions.rows).toHaveLength(1);
      expect(Number(sessions.rows[0].duration_minutes)).toBe(12);
      expect(Number(sessions.rows[0].xp_earned)).toBe(12);
    });

    it('attaches contextual start/comeback nudges on /pomodoro start, cancels VC idle timers, and shows XP/unlocks on /pomodoro stop', async () => {
      // Seed user with a stale broken streak (last studied 4 days ago, 1 freeze token -> missed 3 days -> broken -> comeback)
      await ensureGuildSettings(db, 'guild-1');
      await ensureUser(db, 'u-nudge', 'nudger', 'Nudger');
      await getOrInitStreak(db, 'u-nudge');
      await db.execute({
        sql: "UPDATE streaks SET current_streak = 6, longest_streak = 6, last_study_date = '2026-03-11', freeze_tokens = 1 WHERE user_id = 'u-nudge'",
        args: [],
      });

      const cancelSpy = vi.spyOn(deps.vcTracker!, 'cancelIdleTimersForUser');
      const comebackStart = createMockChatInteraction({
        commandName: 'pomodoro',
        subcommand: 'start',
        userId: 'u-nudge',
        strings: { mode: 'solo', preset: '50_10' },
      });
      await handleChatInputCommand(comebackStart.interaction, deps);
      expect(cancelSpy).toHaveBeenCalledWith('u-nudge');
      expect((comebackStart.edits[0] as { content?: string }).content).toContain(
        'Welcome back',
      );

      // Stop after 50m -> earns 50 XP + unlocks deep_50_1 (+30 XP) -> 80 XP total
      nowMs += 50 * 60_000;
      const stopCmd = createMockChatInteraction({
        commandName: 'pomodoro',
        subcommand: 'stop',
        userId: 'u-nudge',
      });
      await handleChatInputCommand(stopCmd.interaction, deps);
      const stopText = (stopCmd.edits[0] as { content: string }).content;
      expect(stopText).toContain('50 XP');
      expect(stopText).toContain('Locked In');

      // Active streak <25m today -> streak extension start nudge
      nowMs += 60_000;
      await ensureUser(db, 'u-streak-nudge', 'sn', 'SN');
      await getOrInitStreak(db, 'u-streak-nudge');
      await db.execute({
        sql: "UPDATE streaks SET current_streak = 3, longest_streak = 3, last_study_date = '2026-03-14', freeze_tokens = 1 WHERE user_id = 'u-streak-nudge'",
        args: [],
      });
      const streakStart = createMockChatInteraction({
        commandName: 'pomodoro',
        subcommand: 'start',
        userId: 'u-streak-nudge',
        strings: { mode: 'solo', preset: '25_5' },
      });
      await handleChatInputCommand(streakStart.interaction, deps);
      expect((streakStart.edits[0] as { content?: string }).content).toContain(
        '25m more today to extend your 3-day streak',
      );
    });

    it('supports /pomodoro restore after stop, preserving the cycle and remaining time', async () => {
      const start = createMockChatInteraction({
        commandName: 'pomodoro',
        subcommand: 'start',
        channelId: 'ch-1',
        userId: 'host-restore',
        strings: { mode: 'solo', preset: '25_5' },
      });
      await handleChatInputCommand(start.interaction, deps);
      expect(deps.timerManager.getActiveCount()).toBe(1);

      // Stop after 10m -> stop response includes Resume Cycle button
      nowMs += 10 * 60_000;
      const stop = createMockChatInteraction({
        commandName: 'pomodoro',
        subcommand: 'stop',
        channelId: 'ch-1',
        userId: 'host-restore',
      });
      await handleChatInputCommand(stop.interaction, deps);
      const stopEdit = stop.edits[0] as {
        content: string;
        components: Array<{
          toJSON: () => {
            components: Array<{ custom_id: string }>;
          };
        }>;
      };
      expect(stopEdit.content).toContain('10m');
      expect(
        stopEdit.components[0].toJSON().components[0].custom_id,
      ).toBe('pomo:restore:1');

      const cancelled = await getPomodoroById(db, 1);
      expect(cancelled?.status).toBe('cancelled');
      expect(cancelled?.remaining_seconds).toBe(15 * 60);

      // Restore 20m later via slash command
      nowMs += 20 * 60_000;
      const restore = createMockChatInteraction({
        commandName: 'pomodoro',
        subcommand: 'restore',
        channelId: 'ch-1',
        userId: 'host-restore',
      });
      await handleChatInputCommand(restore.interaction, deps);
      expect((restore.edits[0] as { content: string }).content).toContain(
        'Restored Pomodoro #1',
      );
      const restored = await getPomodoroById(db, 1);
      expect(restored?.status).toBe('running');
      expect(restored?.phase).toBe('work');
      expect(restored?.cycle_number).toBe(1);
      expect(restored?.remaining_seconds).toBeNull();
      expect(restored?.ends_at).toBe(
        new Date(nowMs + 15 * 60_000).toISOString(),
      );
      expect(deps.timerManager.getActiveCount()).toBe(1);
    });

    it('rejects /pomodoro join with an explicit pomodoro_id from another guild and leaves participants unchanged', async () => {
      const created = await createPomodoro(db, {
        guildId: 'guild-other',
        channelId: 'ch-other',
        hostUserId: 'host-other',
        mode: 'group',
        workMinutes: 25,
        shortBreakMinutes: 5,
        longBreakMinutes: 15,
        totalCycles: 4,
        nowMs,
      });
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      const joinCrossGuild = createMockChatInteraction({
        commandName: 'pomodoro',
        subcommand: 'join',
        guildId: 'guild-1',
        channelId: 'ch-1',
        userId: 'user-2',
        integers: { pomodoro_id: created.pomodoro.pomodoro_id },
      });
      await handleChatInputCommand(joinCrossGuild.interaction, deps);

      expect(joinCrossGuild.edits).toHaveLength(1);
      expect(
        (joinCrossGuild.edits[0] as { content: string }).content,
      ).toBe('No active Group Pomodoro lobby found to join.');

      const after = await getPomodoroById(db, created.pomodoro.pomodoro_id);
      expect(after?.participants).toEqual(['host-other']);
      expect(editChannelMessage).not.toHaveBeenCalled();
    });

    it('does not operate across guilds on /pomodoro stop or /pomodoro status', async () => {
      const created = await createPomodoro(db, {
        guildId: 'guild-other',
        channelId: 'ch-other',
        hostUserId: 'host-other',
        mode: 'solo',
        workMinutes: 25,
        shortBreakMinutes: 5,
        longBreakMinutes: 15,
        totalCycles: 4,
        nowMs,
      });
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      deps.timerManager.registerTimer(created.pomodoro);

      const statusOtherGuild = createMockChatInteraction({
        commandName: 'pomodoro',
        subcommand: 'status',
        guildId: 'guild-1',
        channelId: 'ch-1',
        userId: 'host-other',
      });
      await handleChatInputCommand(statusOtherGuild.interaction, deps);
      expect(
        (statusOtherGuild.edits[0] as { content: string }).content,
      ).toBe('No active Pomodoro session found for you or this channel.');

      const stopOtherGuild = createMockChatInteraction({
        commandName: 'pomodoro',
        subcommand: 'stop',
        guildId: 'guild-1',
        channelId: 'ch-1',
        userId: 'host-other',
      });
      await handleChatInputCommand(stopOtherGuild.interaction, deps);
      expect(
        (stopOtherGuild.edits[0] as { content: string }).content,
      ).toBe('No active Pomodoro session found for you or this channel.');

      const after = await getPomodoroById(db, created.pomodoro.pomodoro_id);
      expect(after?.status).toBe('running');
    });
  });

  describe('/setup', () => {
    it('requires ManageGuild/Administrator and rejects announcement channels', async () => {
      const nonAdmin = createMockChatInteraction({
        commandName: 'setup',
        userId: 'user-1',
      });
      await handleChatInputCommand(nonAdmin.interaction, deps);
      expect(nonAdmin.replyMock).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining('Administrator'),
          flags: MessageFlags.Ephemeral,
        }),
      );

      const annSetup = createMockChatInteraction({
        commandName: 'setup',
        manageGuild: true,
        channels: {
          wins_channel: { id: 'ann-1', type: ChannelType.GuildAnnouncement },
        },
      });
      await handleChatInputCommand(annSetup.interaction, deps);
      expect(annSetup.replyMock).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining('20022'),
        }),
      );
    });

    it('persists study channels, tracked VCs, and cycles_before_long_break', async () => {
      const addSetup = createMockChatInteraction({
        commandName: 'setup',
        manageGuild: true,
        channels: {
          pomodoro_channel: { id: 'text-pomo', type: ChannelType.GuildText },
          wins_channel: { id: 'text-wins', type: ChannelType.GuildText },
          study_vc: { id: 'vc-10', type: ChannelType.GuildVoice },
        },
        booleans: {
          allow_vc_tracking: true,
          pause_on_deafen: false,
        },
        integers: {
          cycles_before_long_break: 3,
        },
      });

      await handleChatInputCommand(addSetup.interaction, deps);
      const settings = await getGuildSettings(db, 'guild-1');
      expect(settings.pomodoro_channel_id).toBe('text-pomo');
      expect(settings.wins_channel_id).toBe('text-wins');
      expect(settings.study_vc_channel_ids).toEqual(['vc-10']);
      expect(settings.allow_vc_tracking).toBe(1);
      expect(settings.pause_on_deafen).toBe(0);
      expect(settings.cycles_before_long_break).toBe(3);

      const removeSetup = createMockChatInteraction({
        commandName: 'setup',
        admin: true,
        channels: {
          remove_vc: { id: 'vc-10', type: ChannelType.GuildVoice },
        },
      });
      await handleChatInputCommand(removeSetup.interaction, deps);
      const afterRemove = await getGuildSettings(db, 'guild-1');
      expect(afterRemove.study_vc_channel_ids).toEqual([]);
    });
  });

  describe('/todo', () => {
    it('returns empty components on /todo view with 0 open tasks (no 50035 error)', async () => {
      const viewEmpty = createMockChatInteraction({
        commandName: 'todo',
        subcommand: 'view',
      });
      await handleChatInputCommand(viewEmpty.interaction, deps);
      const edit = viewEmpty.edits[0] as { components: unknown[] };
      expect(edit.components).toEqual([]);
    });

    it('opens modal when /todo add omits title, sanitizes mentions, and enforces 20 open task cap', async () => {
      const modalTrigger = createMockChatInteraction({
        commandName: 'todo',
        subcommand: 'add',
      });
      await handleChatInputCommand(modalTrigger.interaction, deps);
      expect(modalTrigger.deferReplyMock).not.toHaveBeenCalled();
      expect(modalTrigger.showModalMock).toHaveBeenCalledTimes(1);

      // Seed 20 open tasks directly
      for (let i = 1; i <= 20; i++) {
        await addTask(db, {
          userId: 'user-1',
          guildId: 'guild-1',
          title: `Task ${i}`,
        });
      }

      const overCap = createMockChatInteraction({
        commandName: 'todo',
        subcommand: 'add',
        strings: { title: 'Task 21 @everyone <@&999>' },
        integers: { estimated_pomodoros: 2 },
      });
      await handleChatInputCommand(overCap.interaction, deps);
      expect((overCap.edits[0] as { content: string }).content).toContain(
        '20',
      );

      // User 2 adds with mention injection -> sanitized
      const u2Add = createMockChatInteraction({
        commandName: 'todo',
        subcommand: 'add',
        userId: 'user-2',
        strings: { title: 'Ping @here <@&12345>' },
        integers: { estimated_pomodoros: 3 },
      });
      await handleChatInputCommand(u2Add.interaction, deps);
      const tasks = await listTasks(db, 'user-2');
      expect(tasks).toHaveLength(1);
      expect(tasks[0].title).not.toContain('@here');
      expect(tasks[0].title).toContain('@[role]');
    });
  });

  describe('/stats and /settings', () => {
    it('renders /stats with Phase 2 level/XP, rolled-over streak, badge count, comeback line, and 3 fields on single-period views', async () => {
      await ensureGuildSettings(db, 'guild-1');
      await ensureUser(db, 'user-1', 'alice', 'Alice');
      await db.execute({
        sql: "UPDATE users SET total_xp = 150, level = 2 WHERE user_id = 'user-1'",
        args: [],
      });
      await getOrInitStreak(db, 'user-1');
      await db.execute({
        sql: "UPDATE streaks SET current_streak = 4, longest_streak = 7, last_study_date = '2026-03-10', freeze_tokens = 1 WHERE user_id = 'user-1'",
        args: [],
      });
      await db.execute({
        sql: "INSERT INTO user_achievements (user_id, achievement_id, progress_value) VALUES ('user-1', 'streak_7', 7)",
        args: [],
      });

      await recordCompletedSessionIdempotent(db, {
        userId: 'user-1',
        guildId: 'guild-1',
        sourceType: 'pomodoro',
        isCoworking: false,
        startedAt: new Date(nowMs - 30 * 60_000).toISOString(),
        endedAt: new Date(nowMs).toISOString(),
        localDate: '2026-03-15',
        durationMinutes: 30,
        xpEarned: 30,
        idempotencyKey: 'stats-test-1',
      });

      const statsMock = createMockChatInteraction({
        commandName: 'stats',
        strings: { period: 'summary' },
      });
      await handleChatInputCommand(statsMock.interaction, deps);

      const edit = statsMock.edits[0] as {
        embeds: Array<{ toJSON: () => { description?: string; fields?: Array<{ name: string; value: string }> } }>;
      };
      const json = edit.embeds[0].toJSON();
      expect(json.description).toContain('█████░░░░░ 50%');
      expect(json.description).toContain('Level 2');
      expect(json.description).toContain('150 XP');
      expect(json.description).toContain('Welcome back');

      const streakField = json.fields?.find((f) => f.name === 'Streaks & Badges');
      expect(streakField).toBeDefined();
      // Rolled-over streak resets 4 -> 0 (missed 4 days > 1 freeze, consuming 1 -> 0 tokens)
      expect(streakField!.value).toContain('Streak: **0d** (Best: 7d)');
      expect(streakField!.value).toContain('Freezes: **0/2**');
      expect(streakField!.value).toContain('Badges: **1/16**');
      expect(streakField!.value).toContain('Habit Builder');

      // Single-period view keeps exactly 3 fields
      const todayMock = createMockChatInteraction({
        commandName: 'stats',
        strings: { period: 'today' },
      });
      await handleChatInputCommand(todayMock.interaction, deps);
      const todayJson = (
        todayMock.edits[0] as {
          embeds: Array<{ toJSON: () => { fields?: Array<{ name: string }> } }>;
        }
      ).embeds[0].toJSON();
      expect(todayJson.fields).toHaveLength(3);
    });

    it('provides <=25 IANA timezone autocomplete choices, validates /settings, and configures reminder_hour/disable_reminder', async () => {
      const auto = createMockAutocomplete('settings', 'timezone', 'America/');
      await handleAutocomplete(auto.interaction);
      expect(auto.responses).toHaveLength(1);
      expect(auto.responses[0].length).toBeGreaterThan(0);
      expect(auto.responses[0].length).toBeLessThanOrEqual(25);
      expect(auto.responses[0].every((c) => c.value.includes('America/'))).toBe(true);

      const invalidTz = createMockChatInteraction({
        commandName: 'settings',
        strings: { timezone: 'Mars/Olympus' },
      });
      await handleChatInputCommand(invalidTz.interaction, deps);
      expect(invalidTz.replyMock).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining('Invalid IANA timezone'),
          flags: MessageFlags.Ephemeral,
        }),
      );

      // Dual-option rejection: reminder_hour + disable_reminder: true
      const conflictSettings = createMockChatInteraction({
        commandName: 'settings',
        integers: { reminder_hour: 9 },
        booleans: { disable_reminder: true },
      });
      await handleChatInputCommand(conflictSettings.interaction, deps);
      expect(conflictSettings.replyMock).toHaveBeenCalledWith(
        expect.objectContaining({
          content: 'Choose either `reminder_hour` or `disable_reminder`, not both.',
          flags: MessageFlags.Ephemeral,
        }),
      );

      const validSettings = createMockChatInteraction({
        commandName: 'settings',
        strings: {
          timezone: 'America/New_York',
          notification_mode: 'channel',
        },
        integers: { daily_goal_minutes: 120, reminder_hour: 9 },
        booleans: { public_wins: false },
      });
      await handleChatInputCommand(validSettings.interaction, deps);
      const user = await getUser(db, 'user-1');
      expect(user?.timezone).toBe('America/New_York');
      expect(user?.notification_mode).toBe('channel');
      expect(user?.daily_goal_minutes).toBe(120);
      expect(user?.public_wins).toBe(0);
      expect(user?.reminder_hour_local).toBe(9);
      expect((validSettings.edits[0] as { content: string }).content).toContain(
        'Daily Reminder: 09:00 local',
      );

      const disableSettings = createMockChatInteraction({
        commandName: 'settings',
        booleans: { disable_reminder: true },
      });
      await handleChatInputCommand(disableSettings.interaction, deps);
      expect((await getUser(db, 'user-1'))?.reminder_hour_local).toBeNull();
      expect((disableSettings.edits[0] as { content: string }).content).toContain(
        'Daily Reminder: Disabled',
      );
    });
  });

  describe('deployCommands', () => {
    it('builds all 6 slash commands and deploys via PUT without running on import', async () => {
      const payloads = buildCommandPayloads();
      expect(payloads.map((p) => p.name)).toEqual([
        'pomodoro',
        'setup',
        'todo',
        'stats',
        'settings',
        'leaderboard',
      ]);

      const putMock = vi.fn().mockResolvedValue(undefined);
      const res = await deployCommands(
        {
          DISCORD_TOKEN: 'tok',
          DISCORD_CLIENT_ID: 'client-123',
          DISCORD_GUILD_ID: 'guild-456',
        },
        { put: putMock },
      );

      expect(res).toEqual({ scope: 'guild', count: 6 });
      expect(putMock).toHaveBeenCalledWith(
        Routes.applicationGuildCommands('client-123', 'guild-456'),
        { body: payloads },
      );
    });
  });
});
