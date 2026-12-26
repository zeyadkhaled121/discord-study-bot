import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Client as DbClient } from '@libsql/client';
import {
  ChannelType,
  MessageFlags,
  PermissionsBitField,
  type ChatInputCommandInteraction,
} from 'discord.js';
import { createDbClient, initSchema } from '../../src/db/client.js';
import {
  ensureGuildSettings,
  upsertGuildSettings,
} from '../../src/db/repositories/guildRepo.js';
import { recordCompletedSessionIdempotent } from '../../src/db/repositories/sessionRepo.js';
import { ensureUser } from '../../src/db/repositories/userRepo.js';
import {
  handleChatInputCommand,
  type BotDeps,
} from '../../src/discord/commands/index.js';
import {
  createNotificationService,
  type DiscordRestAdapter,
} from '../../src/services/notificationService.js';
import { SlidingWindowRateLimiter } from '../../src/services/rateLimiter.js';
import { createTimerManager } from '../../src/services/timerManager.js';

function createMockLeaderboardInteraction(opts: {
  guildId?: string | null;
  guildName?: string;
  userId?: string;
  username?: string;
  displayName?: string;
  period?: string | null;
  sortBy?: string | null;
  page?: number | null;
}) {
  const replies: unknown[] = [];
  const edits: unknown[] = [];
  let deferred = false;
  let replied = false;

  const interaction = {
    id: 'int-lb',
    type: 2,
    commandName: 'leaderboard',
    guildId: opts.guildId === undefined ? 'g-lb' : opts.guildId,
    guild: opts.guildName ? { name: opts.guildName } : undefined,
    channelId: 'ch-lb',
    channel: { type: ChannelType.GuildText },
    user: {
      id: opts.userId ?? 'u-viewer',
      username: opts.username ?? 'viewer',
      globalName: opts.displayName ?? 'Viewer',
    },
    member: { displayName: opts.displayName ?? 'Viewer' },
    memberPermissions: new PermissionsBitField(),
    get deferred() {
      return deferred;
    },
    get replied() {
      return replied;
    },
    options: {
      getSubcommand: () => '',
      getString: (name: string) => {
        if (name === 'period') return opts.period ?? null;
        if (name === 'sort_by') return opts.sortBy ?? null;
        return null;
      },
      getInteger: (name: string) => {
        if (name === 'page') return opts.page ?? null;
        return null;
      },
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
      return { id: 'msg-lb' };
    }),
    editReply: vi.fn(async (payload: unknown) => {
      replied = true;
      edits.push(payload);
      return { id: 'msg-lb' };
    }),
    followUp: vi.fn(async (payload: unknown) => {
      replies.push(payload);
      return { id: 'msg-lb' };
    }),
    isAutocomplete: () => false,
    isChatInputCommand: () => true,
    isButton: () => false,
    isStringSelectMenu: () => false,
    isModalSubmit: () => false,
  };

  return {
    interaction: interaction as unknown as ChatInputCommandInteraction,
    deferReplyMock: interaction.deferReply,
    replyMock: interaction.reply,
    edits,
  };
}

function getEmbedJson(edits: unknown[]) {
  const payload = edits[0] as {
    embeds: Array<{
      toJSON: () => {
        title?: string;
        description?: string;
        footer?: { text?: string };
        fields?: Array<{ name: string; value: string }>;
      };
    }>;
  };
  return payload.embeds[0].toJSON();
}

describe('/leaderboard integration', () => {
  let db: DbClient;
  let nowMs: number;
  let deps: BotDeps;

  beforeEach(async () => {
    nowMs = Date.UTC(2026, 2, 15, 16, 0, 0);
    db = createDbClient(':memory:');
    await initSchema(db);
    await ensureGuildSettings(db, 'g-lb');

    const adapter: DiscordRestAdapter = {
      sendDm: vi.fn().mockResolvedValue(undefined),
      sendChannelMessage: vi.fn().mockResolvedValue(undefined),
      editChannelMessage: vi.fn().mockResolvedValue(undefined),
    };
    const notifications = createNotificationService({ adapter });
    const rateLimiter = new SlidingWindowRateLimiter(() => nowMs);
    const timerManager = createTimerManager({ client: db, notifications });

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
  });

  it('rejects DM usage and renders empty-state embed when no sessions exist', async () => {
    const dmMock = createMockLeaderboardInteraction({ guildId: null });
    await handleChatInputCommand(dmMock.interaction, deps);
    expect(dmMock.replyMock).toHaveBeenCalledWith(
      expect.objectContaining({ flags: MessageFlags.Ephemeral }),
    );

    const emptyMock = createMockLeaderboardInteraction({
      guildName: 'Study @everyone Hall',
      period: 'daily',
      sortBy: 'hours',
    });
    await handleChatInputCommand(emptyMock.interaction, deps);
    expect(emptyMock.deferReplyMock).toHaveBeenCalledWith(undefined);

    const json = getEmbedJson(emptyMock.edits);
    expect(json.title).not.toContain('@everyone');
    expect(json.title).toContain('@\u200beveryone');
    expect(json.description).toContain('No study sessions logged for this period yet');
    expect(json.footer?.text).toBe('Page 1/1 • Not ranked yet in this period');
  });

  it('supports Daily/Weekly/All-Time, Hours vs XP sorting, tie-breaking, plain-text sanitized cached usernames, and footer rank', async () => {
    await ensureUser(db, 'u-111', 'alice', 'Alice @everyone <@&999>');
    await ensureUser(db, 'u-222', 'bob', 'Bob @here');
    await ensureUser(db, 'u-333', 'carol', 'Carol');

    // Give u-111 huge users.total_xp (must not override session xp_earned sum on leaderboard)
    await db.execute({
      sql: "UPDATE users SET level = 4, total_xp = 500 WHERE user_id = 'u-111'",
      args: [],
    });

    // Today (2026-03-15):
    // u-111: 60m, 60 XP
    await recordCompletedSessionIdempotent(db, {
      userId: 'u-111',
      guildId: 'g-lb',
      sourceType: 'pomodoro',
      isCoworking: false,
      startedAt: '2026-03-15T10:00:00.000Z',
      endedAt: '2026-03-15T11:00:00.000Z',
      localDate: '2026-03-15',
      durationMinutes: 60,
      xpEarned: 60,
      idempotencyKey: 'lb-cmd-1',
    });
    // u-222: 60m, 85 XP (wins tie on hours!)
    await recordCompletedSessionIdempotent(db, {
      userId: 'u-222',
      guildId: 'g-lb',
      sourceType: 'pomodoro',
      isCoworking: true,
      startedAt: '2026-03-15T12:00:00.000Z',
      endedAt: '2026-03-15T13:00:00.000Z',
      localDate: '2026-03-15',
      durationMinutes: 60,
      xpEarned: 85,
      idempotencyKey: 'lb-cmd-2',
    });
    // u-333: 30m, 120 XP (highest XP today, fewest hours)
    await recordCompletedSessionIdempotent(db, {
      userId: 'u-333',
      guildId: 'g-lb',
      sourceType: 'pomodoro',
      isCoworking: true,
      startedAt: '2026-03-15T14:00:00.000Z',
      endedAt: '2026-03-15T14:30:00.000Z',
      localDate: '2026-03-15',
      durationMinutes: 30,
      xpEarned: 120,
      idempotencyKey: 'lb-cmd-3',
    });

    // 4 days ago (weekly): u-111 +90m, +90 XP
    await recordCompletedSessionIdempotent(db, {
      userId: 'u-111',
      guildId: 'g-lb',
      sourceType: 'voice',
      isCoworking: false,
      startedAt: '2026-03-11T10:00:00.000Z',
      endedAt: '2026-03-11T11:30:00.000Z',
      localDate: '2026-03-11',
      durationMinutes: 90,
      xpEarned: 90,
      idempotencyKey: 'lb-cmd-4',
    });

    // 20 days ago (all-time): u-333 +200m, +200 XP
    await recordCompletedSessionIdempotent(db, {
      userId: 'u-333',
      guildId: 'g-lb',
      sourceType: 'pomodoro',
      isCoworking: false,
      startedAt: '2026-02-23T10:00:00.000Z',
      endedAt: '2026-02-23T13:20:00.000Z',
      localDate: '2026-02-23',
      durationMinutes: 200,
      xpEarned: 200,
      idempotencyKey: 'lb-cmd-5',
    });

    // 1) Daily by hours: Bob (#1) > Alice (#2) > Carol (#3)
    const dailyHours = createMockLeaderboardInteraction({
      userId: 'u-111',
      username: 'alice',
      displayName: 'Alice @everyone <@&999>',
      period: 'daily',
      sortBy: 'hours',
    });
    await handleChatInputCommand(dailyHours.interaction, deps);
    const dhJson = getEmbedJson(dailyHours.edits);
    const dhSerialized = JSON.stringify(dhJson);
    // Zero <@user_id> mentions inside embed, and @everyone/@here/role mentions sanitized
    expect(dhSerialized).not.toMatch(/<@!?\d+>/);
    expect(dhSerialized).not.toMatch(/@everyone/i);
    expect(dhSerialized).not.toMatch(/@here/i);
    expect(dhSerialized).not.toContain('<@&999>');

    const dhLines = (dhJson.description ?? '').split('\n');
    expect(dhLines[0]).toContain('🥇');
    expect(dhLines[0]).toContain('Bob');
    expect(dhLines[1]).toContain('🥈');
    expect(dhLines[1]).toContain('Alice');
    expect(dhLines[1]).toContain('Lv.4');
    expect(dhLines[2]).toContain('🥉');
    expect(dhLines[2]).toContain('Carol');
    expect(dhJson.footer?.text).toBe('Page 1/1 • Your Rank: #2 (1h 0m • 60 XP)');

    // 2) Daily by XP: Carol (#1, 120 XP) > Bob (#2, 85 XP) > Alice (#3, 60 XP)
    const dailyXp = createMockLeaderboardInteraction({
      userId: 'u-333',
      username: 'carol',
      displayName: 'Carol',
      period: 'daily',
      sortBy: 'xp',
    });
    await handleChatInputCommand(dailyXp.interaction, deps);
    const dxJson = getEmbedJson(dailyXp.edits);
    const dxLines = (dxJson.description ?? '').split('\n');
    expect(dxLines[0]).toContain('Carol');
    expect(dxLines[0]).toContain('120 XP');
    expect(dxLines[1]).toContain('Bob');
    expect(dxJson.footer?.text).toBe('Page 1/1 • Your Rank: #1 (30m • 120 XP)');

    // 3) Weekly default (omitted period/sortBy): Alice (150m) > Bob (60m) > Carol (30m)
    const weeklyDefault = createMockLeaderboardInteraction({
      userId: 'u-unranked',
    });
    await handleChatInputCommand(weeklyDefault.interaction, deps);
    const wJson = getEmbedJson(weeklyDefault.edits);
    expect(wJson.title).toContain('Weekly Study Leaderboard (Focus Hours)');
    expect((wJson.description ?? '').split('\n')[0]).toContain('2h 30m');
    expect(wJson.footer?.text).toBe('Page 1/1 • Not ranked yet in this period');

    // 4) All-Time by hours: Carol (230m) > Alice (150m) > Bob (60m)
    const allTime = createMockLeaderboardInteraction({
      userId: 'u-333',
      username: 'carol',
      displayName: 'Carol',
      period: 'all',
      sortBy: 'hours',
    });
    await handleChatInputCommand(allTime.interaction, deps);
    const aJson = getEmbedJson(allTime.edits);
    expect(aJson.title).toContain('All-Time Study Leaderboard');
    expect((aJson.description ?? '').split('\n')[0]).toContain('Carol');
    expect(aJson.footer?.text).toBe('Page 1/1 • Your Rank: #1 (3h 50m • 320 XP)');
  });

  it('respects leaderboard_public = 0 (ephemeral) and clamps out-of-range page numbers', async () => {
    await upsertGuildSettings(db, 'g-lb', { leaderboard_public: 0 });

    // Insert 12 users to span 2 pages (PAGE_SIZE = 10)
    for (let i = 1; i <= 12; i++) {
      const uid = `u-p-${String(i).padStart(2, '0')}`;
      await ensureUser(db, uid, `user${i}`, `Student ${i}`);
      await recordCompletedSessionIdempotent(db, {
        userId: uid,
        guildId: 'g-lb',
        sourceType: 'pomodoro',
        isCoworking: false,
        startedAt: '2026-03-15T10:00:00.000Z',
        endedAt: '2026-03-15T10:25:00.000Z',
        localDate: '2026-03-15',
        durationMinutes: 130 - i * 5,
        xpEarned: 130 - i * 5,
        idempotencyKey: `lb-page-${i}`,
      });
    }

    // page = 99 clamps to Page 2/2 and defers ephemerally
    const highPage = createMockLeaderboardInteraction({
      userId: 'u-p-12',
      period: 'weekly',
      sortBy: 'hours',
      page: 99,
    });
    await handleChatInputCommand(highPage.interaction, deps);
    expect(highPage.deferReplyMock).toHaveBeenCalledWith({
      flags: MessageFlags.Ephemeral,
    });

    const highJson = getEmbedJson(highPage.edits);
    const lines = (highJson.description ?? '').split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('#11');
    expect(lines[1]).toContain('#12');
    expect(highJson.footer?.text).toContain('Page 2/2 • Your Rank: #12');

    // page = 0 clamps to Page 1/2
    const lowPage = createMockLeaderboardInteraction({
      userId: 'u-p-01',
      period: 'weekly',
      sortBy: 'hours',
      page: 0,
    });
    await handleChatInputCommand(lowPage.interaction, deps);
    const lowJson = getEmbedJson(lowPage.edits);
    expect((lowJson.description ?? '').split('\n')).toHaveLength(10);
    expect(lowJson.footer?.text).toContain('Page 1/2 • Your Rank: #1');
  });
});
