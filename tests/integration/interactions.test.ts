import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Client as DbClient } from '@libsql/client';
import {
  ButtonStyle,
  ChannelType,
  MessageFlags,
  PermissionFlagsBits,
  PermissionsBitField,
  type ButtonInteraction,
  type Client,
  type Guild,
  type ModalSubmitInteraction,
  type StringSelectMenuInteraction,
  type VoiceState,
} from 'discord.js';
import { createDbClient, initSchema } from '../../src/db/client.js';
import { upsertGuildSettings } from '../../src/db/repositories/guildRepo.js';
import {
  createPomodoro,
  getPomodoroById,
  setPomodoroMessageId,
} from '../../src/db/repositories/pomodoroRepo.js';
import { getOpenVcSession } from '../../src/db/repositories/sessionRepo.js';
import { addTask, listTasks } from '../../src/db/repositories/taskRepo.js';
import type { BotDeps } from '../../src/discord/commands/index.js';
import { handleInteractionCreate } from '../../src/discord/events/interactionCreate.js';
import { handleReadyEvent } from '../../src/discord/events/ready.js';
import { handleVoiceStateUpdateEvent } from '../../src/discord/events/voiceStateUpdate.js';
import {
  createNotificationService,
  type DiscordRestAdapter,
} from '../../src/services/notificationService.js';
import { SlidingWindowRateLimiter } from '../../src/services/rateLimiter.js';
import { createTimerManager } from '../../src/services/timerManager.js';
import { createVcTracker } from '../../src/services/vcTracker.js';

function createMockButton(opts: {
  customId: string;
  userId: string;
  username?: string;
  displayName?: string;
  guildId?: string;
  channelId?: string;
  messageId?: string;
  admin?: boolean;
}) {
  const replies: unknown[] = [];
  const updates: unknown[] = [];
  let deferred = false;
  let replied = false;

  const perms = new PermissionsBitField();
  if (opts.admin) {
    perms.add(PermissionFlagsBits.Administrator);
  }

  const interaction = {
    id: `btn-${opts.userId}`,
    type: 3,
    customId: opts.customId,
    guildId: opts.guildId ?? 'guild-1',
    channelId: opts.channelId ?? 'ch-1',
    message: { id: opts.messageId ?? 'msg-lobby-1' },
    user: {
      id: opts.userId,
      username: opts.username ?? opts.userId,
      globalName: opts.displayName ?? opts.userId,
    },
    member: { displayName: opts.displayName ?? opts.userId },
    memberPermissions: perms,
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
    replyMock: interaction.reply,
    deferUpdateMock: interaction.deferUpdate,
    updateMock: interaction.update,
  };
}

function createMockModalSubmit(opts: {
  customId: string;
  userId?: string;
  guildId?: string;
  channelId?: string;
  channelType?: ChannelType;
  fields: Record<string, string>;
  replyMessageId?: string;
}) {
  const replies: unknown[] = [];
  const edits: unknown[] = [];
  let deferred = false;
  let replied = false;

  const interaction = {
    id: 'modal-1',
    type: 5,
    customId: opts.customId,
    guildId: opts.guildId ?? 'guild-1',
    channelId: opts.channelId ?? 'ch-1',
    channel: { type: opts.channelType ?? ChannelType.GuildText },
    user: {
      id: opts.userId ?? 'user-1',
      username: 'alice',
      globalName: 'Alice',
    },
    member: { displayName: 'Alice' },
    memberPermissions: new PermissionsBitField(),
    get deferred() {
      return deferred;
    },
    get replied() {
      return replied;
    },
    fields: {
      getTextInputValue: (id: string) => {
        if (!(id in opts.fields)) {
          throw new Error(`Missing field ${id}`);
        }
        return opts.fields[id];
      },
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
      return { id: opts.replyMessageId ?? 'msg-modal-1' };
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
    replyMock: interaction.reply,
    deferReplyMock: interaction.deferReply,
    editReplyMock: interaction.editReply,
  };
}

function createMockSelectMenu(opts: {
  customId: string;
  userId?: string;
  values: string[];
}) {
  const updates: unknown[] = [];
  const replies: unknown[] = [];

  const interaction = {
    id: 'select-1',
    type: 3,
    customId: opts.customId,
    guildId: 'guild-1',
    channelId: 'ch-1',
    values: opts.values,
    user: {
      id: opts.userId ?? 'user-1',
      username: 'alice',
      globalName: 'Alice',
    },
    member: { displayName: 'Alice' },
    deferred: false,
    replied: false,
    reply: vi.fn(async (payload: unknown) => {
      replies.push(payload);
    }),
    update: vi.fn(async (payload: unknown) => {
      updates.push(payload);
    }),
    isAutocomplete: () => false,
    isChatInputCommand: () => false,
    isButton: () => false,
    isStringSelectMenu: () => true,
    isModalSubmit: () => false,
  };

  return {
    interaction: interaction as unknown as StringSelectMenuInteraction,
    updates,
    replies,
    updateMock: interaction.update,
  };
}

describe('Discord Component & Event Interactions Integration', () => {
  let db: DbClient;
  let nowMs: number;
  let sendDm: ReturnType<typeof vi.fn>;
  let sendChannelMessage: ReturnType<typeof vi.fn>;
  let editChannelMessage: ReturnType<typeof vi.fn>;
  let deps: BotDeps;

  beforeEach(async () => {
    vi.useFakeTimers();
    nowMs = Date.UTC(2026, 2, 15, 16, 0, 0);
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

    deps = {
      db,
      timerManager,
      notifications,
      rateLimiter,
      now: () => nowMs,
    };
  });

  afterEach(() => {
    deps.timerManager.stop();
    deps.rateLimiter.stopAutoPrune();
    db.close();
    vi.useRealTimers();
  });

  describe('Pomodoro Buttons', () => {
    it('updates solo timers via interaction.update without Bot-REST PATCH and enforces POMO_BUTTON rate limit', async () => {
      const created = await createPomodoro(db, {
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
      if (!created.ok) throw new Error('expected created');
      deps.timerManager.registerTimer(created.pomodoro);

      // Click Pause
      const pauseBtn = createMockButton({
        customId: `pomo:pause:${created.pomodoro.pomodoro_id}`,
        userId: 'host-1',
      });
      await handleInteractionCreate(pauseBtn.interaction, deps);

      expect(pauseBtn.updateMock).toHaveBeenCalledTimes(1);
      expect(editChannelMessage).not.toHaveBeenCalled();
      expect((await getPomodoroById(db, created.pomodoro.pomodoro_id))?.status).toBe(
        'paused',
      );
      expect(deps.timerManager.getActiveCount()).toBe(0);

      // Immediate second click within 2s is rate-limited
      nowMs += 500;
      const spamClick = createMockButton({
        customId: `pomo:pause:${created.pomodoro.pomodoro_id}`,
        userId: 'host-1',
      });
      await handleInteractionCreate(spamClick.interaction, deps);
      expect(spamClick.replyMock).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining('Slow down'),
          flags: MessageFlags.Ephemeral,
        }),
      );

      // After 2s cooldown, Resume works and re-registers timer
      nowMs += 2_000;
      const resumeBtn = createMockButton({
        customId: `pomo:pause:${created.pomodoro.pomodoro_id}`,
        userId: 'host-1',
      });
      await handleInteractionCreate(resumeBtn.interaction, deps);
      expect((await getPomodoroById(db, created.pomodoro.pomodoro_id))?.status).toBe(
        'running',
      );
      expect(deps.timerManager.getActiveCount()).toBe(1);

      // Stop under 10m -> 0m credited, cancelled embed offers Resume Cycle + Eliminate Forever
      nowMs += 5 * 60_000;
      const stopBtn = createMockButton({
        customId: `pomo:stop:${created.pomodoro.pomodoro_id}`,
        userId: 'host-1',
      });
      await handleInteractionCreate(stopBtn.interaction, deps);
      const stopPayload = stopBtn.updates[0] as {
        components: Array<{
          toJSON: () => {
            components: Array<{
              custom_id: string;
              label: string;
              style: number;
            }>;
          };
        }>;
      };
      const stopButtons = stopPayload.components[0].toJSON().components;
      expect(stopButtons[0].custom_id).toBe(
        `pomo:restore:${created.pomodoro.pomodoro_id}`,
      );
      expect(stopButtons[0].label).toBe('Resume Cycle');
      expect(stopButtons[1].custom_id).toBe(
        `pomo:eliminate:${created.pomodoro.pomodoro_id}`,
      );
      expect(stopButtons[1].label).toBe('Eliminate Forever');
      expect(stopButtons[1].style).toBe(ButtonStyle.Danger);
      expect(editChannelMessage).not.toHaveBeenCalled();
    });

    it('eliminates a cancelled Pomodoro forever, removes buttons, and blocks future restores', async () => {
      const created = await createPomodoro(db, {
        guildId: 'guild-1',
        channelId: 'ch-1',
        hostUserId: 'host-1',
        mode: 'solo',
        workMinutes: 25,
        shortBreakMinutes: 5,
        longBreakMinutes: 15,
        totalCycles: 2,
        nowMs,
      });
      if (!created.ok) throw new Error('expected created');
      deps.timerManager.registerTimer(created.pomodoro);

      // Work 10m then stop -> cancelled session with 10m credited
      nowMs += 10 * 60_000;
      const stopBtn = createMockButton({
        customId: `pomo:stop:${created.pomodoro.pomodoro_id}`,
        userId: 'host-1',
      });
      await handleInteractionCreate(stopBtn.interaction, deps);
      expect(
        (await getPomodoroById(db, created.pomodoro.pomodoro_id))?.status,
      ).toBe('cancelled');

      const eliminateBtn = createMockButton({
        customId: `pomo:eliminate:${created.pomodoro.pomodoro_id}`,
        userId: 'host-1',
      });
      await handleInteractionCreate(eliminateBtn.interaction, deps);

      expect(eliminateBtn.updateMock).toHaveBeenCalledTimes(1);
      expect(eliminateBtn.updates[0]).toEqual(
        expect.objectContaining({
          content: expect.stringContaining(
            `Pomodoro #${created.pomodoro.pomodoro_id} eliminated forever`,
          ),
          embeds: [],
          components: [],
        }),
      );
      expect(
        await getPomodoroById(db, created.pomodoro.pomodoro_id),
      ).toBeNull();

      // Earned study history is kept, but the reference to the eliminated session is cleared
      const sessions = await db.execute(
        'SELECT pomodoro_id, duration_minutes FROM study_sessions',
      );
      expect(sessions.rows).toHaveLength(1);
      expect(sessions.rows[0].pomodoro_id).toBeNull();
      expect(Number(sessions.rows[0].duration_minutes)).toBe(10);

      // Restore after elimination fails because the row is gone forever
      nowMs += 3_000;
      const restoreBtn = createMockButton({
        customId: `pomo:restore:${created.pomodoro.pomodoro_id}`,
        userId: 'host-1',
      });
      await handleInteractionCreate(restoreBtn.interaction, deps);
      expect(restoreBtn.replyMock).toHaveBeenCalledWith(
        expect.objectContaining({
          content: 'This Pomodoro session no longer exists.',
        }),
      );
      expect(
        await getPomodoroById(db, created.pomodoro.pomodoro_id),
      ).toBeNull();
    });

    it('requires host/admin to eliminate, rejects active sessions, and clears the group lobby message', async () => {
      const created = await createPomodoro(db, {
        guildId: 'guild-1',
        channelId: 'ch-1',
        hostUserId: 'host-1',
        mode: 'group',
        workMinutes: 25,
        shortBreakMinutes: 5,
        longBreakMinutes: 15,
        totalCycles: 4,
        nowMs,
      });
      if (!created.ok) throw new Error('expected created');
      await setPomodoroMessageId(
        db,
        created.pomodoro.pomodoro_id,
        'msg-grp-elim',
      );
      deps.timerManager.registerTimer(created.pomodoro);

      // Active sessions cannot be eliminated
      const activeElim = createMockButton({
        customId: `pomo:eliminate:${created.pomodoro.pomodoro_id}`,
        userId: 'host-1',
      });
      await handleInteractionCreate(activeElim.interaction, deps);
      expect(activeElim.replyMock).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining('still active'),
          flags: MessageFlags.Ephemeral,
        }),
      );
      expect(
        (await getPomodoroById(db, created.pomodoro.pomodoro_id))?.status,
      ).toBe('running');

      // Stop after 10m -> cancelled
      nowMs += 10 * 60_000;
      const stopBtn = createMockButton({
        customId: `pomo:stop:${created.pomodoro.pomodoro_id}`,
        userId: 'host-1',
      });
      await handleInteractionCreate(stopBtn.interaction, deps);
      expect(
        (await getPomodoroById(db, created.pomodoro.pomodoro_id))?.status,
      ).toBe('cancelled');
      editChannelMessage.mockClear();

      // Non-host non-admin cannot eliminate
      nowMs += 3_000;
      const unauthElim = createMockButton({
        customId: `pomo:eliminate:${created.pomodoro.pomodoro_id}`,
        userId: 'peer-1',
      });
      await handleInteractionCreate(unauthElim.interaction, deps);
      expect(unauthElim.replyMock).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining('host or a server administrator'),
        }),
      );
      expect(
        (await getPomodoroById(db, created.pomodoro.pomodoro_id))?.status,
      ).toBe('cancelled');

      // Admin eliminates from an ephemeral reply: reply updated and lobby message cleared
      const adminElim = createMockButton({
        customId: `pomo:eliminate:${created.pomodoro.pomodoro_id}`,
        userId: 'admin-1',
        admin: true,
        messageId: 'msg-stop-reply',
      });
      await handleInteractionCreate(adminElim.interaction, deps);
      expect(adminElim.updates[0]).toEqual(
        expect.objectContaining({
          content: expect.stringContaining('eliminated forever'),
          embeds: [],
          components: [],
        }),
      );
      expect(editChannelMessage).toHaveBeenCalledWith(
        'ch-1',
        'msg-grp-elim',
        expect.objectContaining({
          content: expect.stringContaining('eliminated forever'),
          embeds: [],
          components: [],
        }),
      );
      expect(
        await getPomodoroById(db, created.pomodoro.pomodoro_id),
      ).toBeNull();
    });

    it('cancels from where it stopped and restores the exact cycle, phase, remaining time, and credit', async () => {
      const created = await createPomodoro(db, {
        guildId: 'guild-1',
        channelId: 'ch-1',
        hostUserId: 'host-1',
        mode: 'solo',
        workMinutes: 25,
        shortBreakMinutes: 5,
        longBreakMinutes: 15,
        totalCycles: 2,
        nowMs,
      });
      if (!created.ok) throw new Error('expected created');
      deps.timerManager.registerTimer(created.pomodoro);

      // Work 10m, then Stop -> cancellation preserves 15m remaining + logs 10m
      nowMs += 10 * 60_000;
      const stopBtn = createMockButton({
        customId: `pomo:stop:${created.pomodoro.pomodoro_id}`,
        userId: 'host-1',
      });
      await handleInteractionCreate(stopBtn.interaction, deps);
      let row = await getPomodoroById(db, created.pomodoro.pomodoro_id);
      expect(row?.status).toBe('cancelled');
      expect(row?.phase).toBe('work');
      expect(row?.cycle_number).toBe(1);
      expect(row?.remaining_seconds).toBe(15 * 60);
      expect(deps.timerManager.getActiveCount()).toBe(0);

      // Wait 30m before restoring -> timer resumes with the saved 15m remaining
      nowMs += 30 * 60_000;
      const restoreBtn = createMockButton({
        customId: `pomo:restore:${created.pomodoro.pomodoro_id}`,
        userId: 'host-1',
      });
      await handleInteractionCreate(restoreBtn.interaction, deps);
      row = await getPomodoroById(db, created.pomodoro.pomodoro_id);
      expect(row?.status).toBe('running');
      expect(row?.phase).toBe('work');
      expect(row?.cycle_number).toBe(1);
      expect(row?.remaining_seconds).toBeNull();
      expect(row?.ends_at).toBe(new Date(nowMs + 15 * 60_000).toISOString());
      expect(deps.timerManager.getActiveCount()).toBe(1);
      expect(restoreBtn.updateMock).toHaveBeenCalledTimes(1);

      // Finishing the remaining 15m credits the rest of the cycle (10m + 15m = 25m)
      nowMs += 15 * 60_000;
      await deps.timerManager.onWake();
      expect(
        (await getPomodoroById(db, created.pomodoro.pomodoro_id))?.phase,
      ).toBe('short_break');
      const userRes = await db.execute(
        "SELECT total_focus_minutes, total_sessions FROM users WHERE user_id = 'host-1'",
      );
      expect(Number(userRes.rows[0].total_focus_minutes)).toBe(25);
      expect(Number(userRes.rows[0].total_sessions)).toBe(2);
    });

    it('enforces host/admin auth on restore and restores group lobbies in place', async () => {
      const created = await createPomodoro(db, {
        guildId: 'guild-1',
        channelId: 'ch-1',
        hostUserId: 'host-1',
        mode: 'group',
        workMinutes: 25,
        shortBreakMinutes: 5,
        longBreakMinutes: 15,
        totalCycles: 4,
        nowMs,
      });
      if (!created.ok) throw new Error('expected created');
      await setPomodoroMessageId(db, created.pomodoro.pomodoro_id, 'msg-grp-restore');
      deps.timerManager.registerTimer(created.pomodoro);

      nowMs += 10 * 60_000;
      const stopBtn = createMockButton({
        customId: `pomo:stop:${created.pomodoro.pomodoro_id}`,
        userId: 'host-1',
      });
      await handleInteractionCreate(stopBtn.interaction, deps);
      expect(
        (await getPomodoroById(db, created.pomodoro.pomodoro_id))?.status,
      ).toBe('cancelled');

      // Non-host non-admin cannot restore
      const unauthRestore = createMockButton({
        customId: `pomo:restore:${created.pomodoro.pomodoro_id}`,
        userId: 'peer-1',
      });
      await handleInteractionCreate(unauthRestore.interaction, deps);
      expect(unauthRestore.replyMock).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining('host or a server administrator'),
        }),
      );
      expect(
        (await getPomodoroById(db, created.pomodoro.pomodoro_id))?.status,
      ).toBe('cancelled');

      // Admin can restore and lobby message is edited back to running
      nowMs += 5 * 60_000;
      const adminRestore = createMockButton({
        customId: `pomo:restore:${created.pomodoro.pomodoro_id}`,
        userId: 'admin-1',
        admin: true,
      });
      await handleInteractionCreate(adminRestore.interaction, deps);
      expect(adminRestore.deferUpdateMock).toHaveBeenCalledTimes(1);
      expect(editChannelMessage).toHaveBeenLastCalledWith(
        'ch-1',
        'msg-grp-restore',
        expect.objectContaining({
          components: expect.any(Array),
        }),
      );
      const restored = await getPomodoroById(db, created.pomodoro.pomodoro_id);
      expect(restored?.status).toBe('running');
      expect(restored?.remaining_seconds).toBeNull();
      expect(restored?.ends_at).toBe(new Date(nowMs + 15 * 60_000).toISOString());
      expect(deps.timerManager.getActiveCount()).toBe(1);
    });

    it('handles group Join, Leave (host rejected), Pause/Stop host/admin auth, and 1.5s debounced embed edit', async () => {
      const created = await createPomodoro(db, {
        guildId: 'guild-1',
        channelId: 'ch-1',
        hostUserId: 'host-1',
        mode: 'group',
        workMinutes: 25,
        shortBreakMinutes: 5,
        longBreakMinutes: 15,
        totalCycles: 4,
        nowMs,
      });
      if (!created.ok) throw new Error('expected created');
      await setPomodoroMessageId(db, created.pomodoro.pomodoro_id, 'msg-grp-1');
      deps.timerManager.registerTimer(created.pomodoro);

      // Peer 1 joins
      const join1 = createMockButton({
        customId: `pomo:join:${created.pomodoro.pomodoro_id}`,
        userId: 'peer-1',
      });
      await handleInteractionCreate(join1.interaction, deps);
      expect(join1.deferUpdateMock).toHaveBeenCalledTimes(1);

      // Peer 2 joins 300ms later -> coalesced into 1 debounced editChannelMessage
      nowMs += 300;
      const join2 = createMockButton({
        customId: `pomo:join:${created.pomodoro.pomodoro_id}`,
        userId: 'peer-2',
      });
      await handleInteractionCreate(join2.interaction, deps);
      expect(editChannelMessage).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1_500);
      expect(editChannelMessage).toHaveBeenCalledTimes(1);

      const afterJoins = await getPomodoroById(db, created.pomodoro.pomodoro_id);
      expect(afterJoins?.participants).toEqual(['host-1', 'peer-1', 'peer-2']);

      // Host cannot leave
      const hostLeave = createMockButton({
        customId: `pomo:leave:${created.pomodoro.pomodoro_id}`,
        userId: 'host-1',
      });
      await handleInteractionCreate(hostLeave.interaction, deps);
      expect(hostLeave.replyMock).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining('host'),
          flags: MessageFlags.Ephemeral,
        }),
      );

      // Peer 2 leaves
      nowMs += 3_000;
      const peerLeave = createMockButton({
        customId: `pomo:leave:${created.pomodoro.pomodoro_id}`,
        userId: 'peer-2',
      });
      await handleInteractionCreate(peerLeave.interaction, deps);
      await vi.advanceTimersByTimeAsync(1_500);
      expect(
        (await getPomodoroById(db, created.pomodoro.pomodoro_id))?.participants,
      ).toEqual(['host-1', 'peer-1']);

      // Non-host, non-admin cannot pause or stop
      const unauthPause = createMockButton({
        customId: `pomo:pause:${created.pomodoro.pomodoro_id}`,
        userId: 'peer-1',
      });
      await handleInteractionCreate(unauthPause.interaction, deps);
      expect(unauthPause.replyMock).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining('host or a server administrator'),
        }),
      );

      // Advance 15 minutes; admin stops group Pomodoro -> credits 15m with xp_earned=0 & offers Resume Cycle
      nowMs += 15 * 60_000;
      const adminStop = createMockButton({
        customId: `pomo:stop:${created.pomodoro.pomodoro_id}`,
        userId: 'admin-1',
        admin: true,
      });
      await handleInteractionCreate(adminStop.interaction, deps);
      expect(adminStop.deferUpdateMock).toHaveBeenCalledTimes(1);
      const lastEdit = editChannelMessage.mock.calls.at(-1);
      expect(lastEdit?.[0]).toBe('ch-1');
      expect(lastEdit?.[1]).toBe('msg-grp-1');
      expect(
        JSON.stringify(lastEdit?.[2]?.components ?? []),
      ).toContain(`pomo:restore:${created.pomodoro.pomodoro_id}`);

      const sessions = await db.execute(
        'SELECT user_id, duration_minutes, xp_earned FROM study_sessions ORDER BY user_id ASC',
      );
      expect(sessions.rows).toHaveLength(2);
      expect(Number(sessions.rows[0].duration_minutes)).toBe(15);
      expect(Number(sessions.rows[0].xp_earned)).toBe(0);
    });

    it('rejects cross-guild button interactions (pause/stop) even from an admin of guild-other', async () => {
      const created = await createPomodoro(db, {
        guildId: 'guild-1',
        channelId: 'ch-1',
        hostUserId: 'host-1',
        mode: 'group',
        workMinutes: 25,
        shortBreakMinutes: 5,
        longBreakMinutes: 15,
        totalCycles: 4,
        nowMs,
      });
      if (!created.ok) throw new Error('expected created');
      await setPomodoroMessageId(db, created.pomodoro.pomodoro_id, 'msg-grp-x');
      deps.timerManager.registerTimer(created.pomodoro);

      const crossPause = createMockButton({
        customId: `pomo:pause:${created.pomodoro.pomodoro_id}`,
        userId: 'other-admin',
        guildId: 'guild-other',
        channelId: 'ch-other',
        admin: true,
      });
      await handleInteractionCreate(crossPause.interaction, deps);

      expect(crossPause.replyMock).toHaveBeenCalledWith({
        content: 'This Pomodoro session no longer exists.',
        flags: MessageFlags.Ephemeral,
      });
      expect(
        (await getPomodoroById(db, created.pomodoro.pomodoro_id))?.status,
      ).toBe('running');

      nowMs += 3_000;
      const crossStop = createMockButton({
        customId: `pomo:stop:${created.pomodoro.pomodoro_id}`,
        userId: 'other-admin',
        guildId: 'guild-other',
        channelId: 'ch-other',
        admin: true,
      });
      await handleInteractionCreate(crossStop.interaction, deps);

      expect(crossStop.replyMock).toHaveBeenCalledWith({
        content: 'This Pomodoro session no longer exists.',
        flags: MessageFlags.Ephemeral,
      });
      expect(
        (await getPomodoroById(db, created.pomodoro.pomodoro_id))?.status,
      ).toBe('running');
      expect(deps.timerManager.getActiveCount()).toBe(1);
      expect(editChannelMessage).not.toHaveBeenCalled();
    });
  });

  describe('Custom Pomodoro Modal', () => {
    it('rejects out-of-range bounds and accepts valid custom solo/group modal', async () => {
      const badWork = createMockModalSubmit({
        customId: 'pomo:custom_modal:solo',
        fields: {
          work_minutes: '5', // < 10
          short_break_minutes: '5',
          long_break_minutes: '15',
          total_cycles: '4',
          goal: 'Test',
        },
      });
      await handleInteractionCreate(badWork.interaction, deps);
      expect(badWork.replyMock).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining('10 and 120'),
          flags: MessageFlags.Ephemeral,
        }),
      );

      const badCycles = createMockModalSubmit({
        customId: 'pomo:custom_modal:solo',
        fields: {
          work_minutes: '45',
          short_break_minutes: '10',
          long_break_minutes: '20',
          total_cycles: '9', // > 8
          goal: '',
        },
      });
      await handleInteractionCreate(badCycles.interaction, deps);
      expect(badCycles.replyMock).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining('1 and 8'),
        }),
      );

      const validGroup = createMockModalSubmit({
        customId: 'pomo:custom_modal:group',
        fields: {
          work_minutes: '60',
          short_break_minutes: '10',
          long_break_minutes: '25',
          total_cycles: '3',
          goal: 'Algorithms @everyone',
        },
        replyMessageId: 'msg-custom-grp',
      });
      await handleInteractionCreate(validGroup.interaction, deps);
      expect(validGroup.deferReplyMock).toHaveBeenCalledWith(undefined);

      const row = await getPomodoroById(db, 1);
      expect(row?.mode).toBe('group');
      expect(row?.work_minutes).toBe(60);
      expect(row?.short_break_minutes).toBe(10);
      expect(row?.long_break_minutes).toBe(25);
      expect(row?.total_cycles).toBe(3);
      expect(row?.message_id).toBe('msg-custom-grp');
      expect(row?.session_goal).toContain('@\u200beveryone');
    });
  });

  describe('Todo Modal & Select Menu', () => {
    it('adds via todo:add_modal and toggles completion via todo:toggle removing empty select menu', async () => {
      const addModal = createMockModalSubmit({
        customId: 'todo:add_modal',
        fields: {
          title: 'Finish lab report @here',
          estimated_pomodoros: '2',
        },
      });
      await handleInteractionCreate(addModal.interaction, deps);

      const tasksAfterAdd = await listTasks(db, 'user-1');
      expect(tasksAfterAdd).toHaveLength(1);
      expect(tasksAfterAdd[0].title).toContain('@\u200bhere');

      const toggleSelect = createMockSelectMenu({
        customId: 'todo:toggle',
        values: [String(tasksAfterAdd[0].task_id)],
      });
      await handleInteractionCreate(toggleSelect.interaction, deps);

      expect(toggleSelect.updateMock).toHaveBeenCalledTimes(1);
      const updateArg = toggleSelect.updates[0] as { components: unknown[] };
      // All open tasks completed -> components MUST be [] to avoid 50035
      expect(updateArg.components).toEqual([]);

      const tasksAfterToggle = await listTasks(db, 'user-1');
      expect(tasksAfterToggle[0].is_completed).toBe(1);
    });
  });

  describe('Gateway Ready & VoiceStateUpdate Events', () => {
    it('runs timerManager.rehydrateOnBoot BEFORE vcTracker.reconcileGuildOnCreate on ready', async () => {
      const callOrder: string[] = [];
      const rehydrateSpy = vi
        .spyOn(deps.timerManager, 'rehydrateOnBoot')
        .mockImplementation(async () => {
          callOrder.push('rehydrateOnBoot');
          return {
            rehydratedFuture: 0,
            tier1Recovered: 0,
            tier2Recovered: 0,
            tier3ExpiredStale: 0,
          };
        });

      const vcTracker = createVcTracker({ client: db, now: () => nowMs });
      const reconcileSpy = vi
        .spyOn(vcTracker, 'reconcileGuildOnCreate')
        .mockImplementation(async () => {
          callOrder.push('reconcileGuildOnCreate');
          return { closed: 0, kept: 0, adopted: 0 };
        });

      const fakeGuild = {
        id: 'guild-1',
        afkChannelId: null,
        voiceStates: {
          cache: new Map(),
        },
      } as unknown as Guild;

      const fakeClient = {
        user: { tag: 'StudyBot#0001' },
        guilds: {
          cache: new Map([['guild-1', fakeGuild]]),
        },
        users: {
          cache: new Map(),
        },
      } as unknown as Client<true>;

      let gatewayReadyFlag = false;
      await handleReadyEvent(fakeClient, {
        timerManager: deps.timerManager,
        vcTracker,
        onGatewayReady: () => {
          gatewayReadyFlag = true;
        },
      });

      expect(gatewayReadyFlag).toBe(true);
      expect(rehydrateSpy).toHaveBeenCalledTimes(1);
      expect(reconcileSpy).toHaveBeenCalledTimes(1);
      expect(callOrder).toEqual(['rehydrateOnBoot', 'reconcileGuildOnCreate']);

      const syncCommands = vi
        .fn()
        .mockResolvedValueOnce({ scope: 'global', count: 6 })
        .mockRejectedValueOnce(new Error('Discord REST 503'));

      await handleReadyEvent(fakeClient, {
        timerManager: deps.timerManager,
        vcTracker,
        syncCommands,
      });
      await expect(
        handleReadyEvent(fakeClient, {
          timerManager: deps.timerManager,
          vcTracker,
          syncCommands,
        }),
      ).resolves.toBeUndefined();
      expect(syncCommands).toHaveBeenCalledTimes(2);
    });

    it('maps VoiceStateUpdate and opens/closes VC sessions via VcTracker', async () => {
      await upsertGuildSettings(db, 'guild-1', {
        study_vc_channel_ids: ['vc-study'],
        allow_vc_tracking: 1,
        pause_on_deafen: 1,
      });

      const vcTracker = createVcTracker({ client: db, now: () => nowMs });

      const makeVoiceState = (channelId: string | null): VoiceState =>
        ({
          id: 'vc-user-1',
          guild: { id: 'guild-1', afkChannelId: 'vc-afk' },
          channelId,
          channel: channelId ? { type: ChannelType.GuildVoice } : null,
          member: {
            displayName: 'Bob',
            user: { id: 'vc-user-1', username: 'bob', globalName: 'Bob', bot: false },
          },
          client: { users: { cache: new Map() } },
          selfDeaf: false,
          serverDeaf: false,
          selfMute: true,
          suppress: false,
        }) as unknown as VoiceState;

      await handleVoiceStateUpdateEvent(
        makeVoiceState(null),
        makeVoiceState('vc-study'),
        vcTracker,
      );

      const open = await getOpenVcSession(db, 'vc-user-1', 'guild-1');
      expect(open).not.toBeNull();
      expect(open?.channel_id).toBe('vc-study');

      nowMs += 15 * 60_000;
      await handleVoiceStateUpdateEvent(
        makeVoiceState('vc-study'),
        makeVoiceState(null),
        vcTracker,
      );

      const closed = await getOpenVcSession(db, 'vc-user-1', 'guild-1');
      expect(closed).toBeNull();
    });
  });
});
