import {
  ActionRowBuilder,
  ChannelType,
  MessageFlags,
  ModalBuilder,
  PermissionFlagsBits,
  SlashCommandBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ChatInputCommandInteraction,
  type PermissionsBitField,
} from 'discord.js';
import {
  computeLocalDate,
  LIMITS,
  POMODORO_PRESETS,
  RATE_LIMITS,
  sanitizeMentionText,
  type PomodoroPresetKey,
} from '../../config/constants.js';
import { getGuildSettings } from '../../db/repositories/guildRepo.js';
import {
  createPomodoro,
  findChannelActiveGroupPomodoro,
  findLatestCancelledPomodoroForUserOrChannel,
  findUserActivePomodoro,
  getPomodoroById,
  joinGroupPomodoro,
  setPomodoroMessageId,
} from '../../db/repositories/pomodoroRepo.js';
import {
  closeAnyOpenVcSessionsForUser,
  getUserDailyMinutesOnLocalDate,
} from '../../db/repositories/sessionRepo.js';
import { getOrInitStreak } from '../../db/repositories/streakRepo.js';
import type {
  ActivePomodoroRow,
  PomodoroMode,
} from '../../db/repositories/types.js';
import { ensureUser, getUser } from '../../db/repositories/userRepo.js';
import { dispatchStudyWinsCelebrations } from '../../services/celebrationService.js';
import {
  formatUnlockLines,
  getEndNudge,
  getStartNudge,
} from '../../services/nudgeService.js';
import type { ProgressionResult } from '../../services/progressionService.js';
import { buildPomodoroActionRows, buildPomodoroEmbed } from '../embeds.js';
import type { BotDeps } from './index.js';

export async function closeVcSessionsOnPomodoroAction(
  deps: BotDeps,
  userId: string,
  nowMs: number,
  fallbackChannelId: string,
): Promise<void> {
  deps.vcTracker?.cancelIdleTimersForUser(userId);
  if (!deps.progression) {
    await closeAnyOpenVcSessionsForUser(deps.db, userId, nowMs);
    return;
  }

  const outcome = await deps.progression.closeAnyOpenVcSessionsWithProgression(
    deps.db,
    userId,
    nowMs,
  );

  for (const prog of outcome.progressions) {
    if (prog.notificationMode !== 'silent') {
      const lines = deps.nudges
        ? deps.nudges.formatPrivateProgressionLines(prog)
        : (() => {
            const out = formatUnlockLines(prog);
            const endNudge = getEndNudge({
              todayMinutesBefore: prog.todayMinutesBefore,
              todayMinutesAfter: prog.todayMinutesAfter,
              dailyGoalMinutes: prog.dailyGoalMinutes,
              currentStreak: prog.streakResult.streak.current_streak,
            });
            if (endNudge) {
              out.push(endNudge);
            }
            return out;
          })();
      if (lines.length > 0) {
        await deps.notifications.notifyUserWithFallback({
          userId: prog.userId,
          mode: prog.notificationMode,
          fallbackChannelId,
          content: lines.join('\n'),
        });
      }
    }

    await dispatchStudyWinsCelebrations(
      {
        client: deps.db,
        notifications: deps.notifications,
        logger: deps.logger,
      },
      prog,
    );
  }
}

export async function resolveStartNudgeContent(
  deps: BotDeps,
  userId: string,
  nowMs: number,
): Promise<string | undefined> {
  const user = await getUser(deps.db, userId);
  const timezone = user?.timezone ?? 'UTC';
  const todayLocalDate = computeLocalDate(nowMs, timezone);
  const streak = await getOrInitStreak(deps.db, userId);
  const todayMinutes = await getUserDailyMinutesOnLocalDate(
    deps.db,
    userId,
    todayLocalDate,
  );
  const nudge = deps.nudges
    ? deps.nudges.getStartNudge({ streak, todayLocalDate, todayMinutes })
    : getStartNudge({ streak, todayLocalDate, todayMinutes });
  return nudge ?? undefined;
}

export function formatStopSummaryContent(
  deps: BotDeps,
  pomodoroId: number,
  actorUserId: string,
  creditedMinutes: number,
  progressions?: ProgressionResult[],
): string {
  if (creditedMinutes <= 0) {
    return `🛑 Stopped Pomodoro #${pomodoroId}. Ended under 10 minutes (\`0m\` logged).`;
  }

  if (!progressions || progressions.length === 0) {
    return `🛑 Stopped Pomodoro #${pomodoroId}. Logged **${creditedMinutes}m** of focus time (\`xp_earned = 0\`).`;
  }

  const actorProg = progressions.find((p) => p.userId === actorUserId);
  if (!actorProg) {
    const sample = progressions[0];
    return `🛑 Stopped Pomodoro #${pomodoroId}. Logged **${creditedMinutes}m** of focus time (+**${sample.xpEarned} XP**).`;
  }

  const lines = [
    `🛑 Stopped Pomodoro #${pomodoroId}. Logged **${creditedMinutes}m** of focus time (+**${actorProg.xpEarned} XP** • Lv.${actorProg.newLevel}).`,
  ];
  const extraLines = deps.nudges
    ? deps.nudges.formatPrivateProgressionLines(actorProg)
    : (() => {
        const out = formatUnlockLines(actorProg);
        const endNudge = getEndNudge({
          todayMinutesBefore: actorProg.todayMinutesBefore,
          todayMinutesAfter: actorProg.todayMinutesAfter,
          dailyGoalMinutes: actorProg.dailyGoalMinutes,
          currentStreak: actorProg.streakResult.streak.current_streak,
        });
        if (endNudge) {
          out.push(endNudge);
        }
        return out;
      })();
  lines.push(...extraLines);
  return lines.join('\n');
}

export const pomodoroCommandData = new SlashCommandBuilder()
  .setName('pomodoro')
  .setDescription('Start, join, stop, or inspect a Pomodoro study timer')
  .setDMPermission(false)
  .addSubcommand((sub) =>
    sub
      .setName('start')
      .setDescription('Start a solo or group Pomodoro timer')
      .addStringOption((opt) =>
        opt
          .setName('mode')
          .setDescription('Solo (private) or Group (public lobby)')
          .addChoices(
            { name: 'Solo (Private)', value: 'solo' },
            { name: 'Group Lobby (Public)', value: 'group' },
          ),
      )
      .addStringOption((opt) =>
        opt
          .setName('preset')
          .setDescription('Timer preset or Custom modal')
          .addChoices(
            { name: '25m Focus / 5m Break', value: '25_5' },
            { name: '50m Focus / 10m Break', value: '50_10' },
            { name: '90m Focus / 20m Break', value: '90_20' },
            { name: 'Custom (Open Modal)', value: 'custom' },
          ),
      )
      .addStringOption((opt) =>
        opt
          .setName('goal')
          .setDescription('Optional 1-line study goal (max 120 chars)')
          .setMaxLength(LIMITS.MAX_GOAL_LENGTH),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName('join')
      .setDescription('Join an active Group Pomodoro lobby')
      .addIntegerOption((opt) =>
        opt
          .setName('pomodoro_id')
          .setDescription('Group Pomodoro ID (defaults to this channel)')
          .setMinValue(1),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName('stop')
      .setDescription('Stop your active Pomodoro or this channel lobby'),
  )
  .addSubcommand((sub) =>
    sub
      .setName('restore')
      .setDescription(
        'Restore a cancelled Pomodoro and continue from where it stopped',
      )
      .addIntegerOption((opt) =>
        opt
          .setName('pomodoro_id')
          .setDescription('Cancelled Pomodoro ID (defaults to latest)')
          .setMinValue(1),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName('status')
      .setDescription('View your active Pomodoro or this channel lobby'),
  );

export function isGuildAdmin(interaction: {
  memberPermissions?: Readonly<PermissionsBitField> | null;
}): boolean {
  const perms = interaction.memberPermissions;
  if (!perms) {
    return false;
  }
  return (
    perms.has(PermissionFlagsBits.Administrator) ||
    perms.has(PermissionFlagsBits.ManageGuild)
  );
}

export function extractActorNames(interaction: {
  user: { id: string; username?: string; globalName?: string | null };
  member?: { displayName?: string } | unknown;
}): { userId: string; username: string; displayName: string } {
  const username = interaction.user.username || 'Student';
  const memberDisplay =
    interaction.member &&
    typeof interaction.member === 'object' &&
    'displayName' in interaction.member &&
    typeof (interaction.member as { displayName?: unknown }).displayName ===
      'string'
      ? (interaction.member as { displayName: string }).displayName
      : undefined;
  const displayName =
    memberDisplay || interaction.user.globalName || username;
  return { userId: interaction.user.id, username, displayName };
}

export function clampSanitizedGoal(rawGoal: string): string | null {
  const sanitized = sanitizeMentionText(rawGoal);
  if (sanitized.length === 0) {
    return null;
  }
  if (sanitized.length <= LIMITS.MAX_GOAL_LENGTH) {
    return sanitized;
  }
  let out = '';
  for (const cp of Array.from(sanitized)) {
    if (out.length + cp.length > LIMITS.MAX_GOAL_LENGTH) {
      break;
    }
    out += cp;
  }
  const trimmed = out.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function buildCustomPomodoroModal(
  mode: PomodoroMode,
  prefillGoal?: string | null,
): ModalBuilder {
  const modal = new ModalBuilder()
    .setCustomId(`pomo:custom_modal:${mode}`)
    .setTitle(
      mode === 'group'
        ? 'Custom Group Pomodoro'
        : 'Custom Solo Pomodoro',
    );

  const workInput = new TextInputBuilder()
    .setCustomId('work_minutes')
    .setLabel(`Focus Minutes (${LIMITS.MIN_WORK_MIN}–${LIMITS.MAX_WORK_MIN})`)
    .setStyle(TextInputStyle.Short)
    .setRequired(true)
    .setPlaceholder(String(LIMITS.DEFAULT_WORK_MIN))
    .setMaxLength(3);

  const shortBreakInput = new TextInputBuilder()
    .setCustomId('short_break_minutes')
    .setLabel(
      `Short Break Minutes (${LIMITS.MIN_SHORT_BREAK_MIN}–${LIMITS.MAX_SHORT_BREAK_MIN})`,
    )
    .setStyle(TextInputStyle.Short)
    .setRequired(true)
    .setPlaceholder(String(LIMITS.DEFAULT_SHORT_BREAK_MIN))
    .setMaxLength(2);

  const longBreakInput = new TextInputBuilder()
    .setCustomId('long_break_minutes')
    .setLabel(
      `Long Break Minutes (${LIMITS.MIN_LONG_BREAK_MIN}–${LIMITS.MAX_LONG_BREAK_MIN})`,
    )
    .setStyle(TextInputStyle.Short)
    .setRequired(true)
    .setPlaceholder(String(LIMITS.DEFAULT_LONG_BREAK_MIN))
    .setMaxLength(2);

  const cyclesInput = new TextInputBuilder()
    .setCustomId('total_cycles')
    .setLabel(`Cycles (${LIMITS.MIN_CYCLES}–${LIMITS.MAX_CYCLES})`)
    .setStyle(TextInputStyle.Short)
    .setRequired(true)
    .setPlaceholder(String(LIMITS.DEFAULT_CYCLES))
    .setMaxLength(1);

  const goalInput = new TextInputBuilder()
    .setCustomId('goal')
    .setLabel(`Session Goal (optional, max ${LIMITS.MAX_GOAL_LENGTH} chars)`)
    .setStyle(TextInputStyle.Short)
    .setRequired(false)
    .setMaxLength(LIMITS.MAX_GOAL_LENGTH);

  if (prefillGoal && prefillGoal.trim().length > 0) {
    goalInput.setValue(
      sanitizeMentionText(prefillGoal).slice(0, LIMITS.MAX_GOAL_LENGTH),
    );
  }

  modal.addComponents(
    new ActionRowBuilder<TextInputBuilder>().addComponents(workInput),
    new ActionRowBuilder<TextInputBuilder>().addComponents(shortBreakInput),
    new ActionRowBuilder<TextInputBuilder>().addComponents(longBreakInput),
    new ActionRowBuilder<TextInputBuilder>().addComponents(cyclesInput),
    new ActionRowBuilder<TextInputBuilder>().addComponents(goalInput),
  );

  return modal;
}

async function findGuildActivePomodoro(
  deps: BotDeps,
  userId: string,
  guildId: string,
  channelId: string,
): Promise<ActivePomodoroRow | null> {
  const userPomodoro = await findUserActivePomodoro(deps.db, userId);
  if (userPomodoro && userPomodoro.guild_id === guildId) {
    return userPomodoro;
  }

  const channelPomodoro = await findChannelActiveGroupPomodoro(
    deps.db,
    channelId,
  );
  if (channelPomodoro && channelPomodoro.guild_id === guildId) {
    return channelPomodoro;
  }

  return null;
}

export async function handlePomodoroCommand(
  interaction: ChatInputCommandInteraction,
  deps: BotDeps,
): Promise<void> {
  if (!interaction.guildId || !interaction.channelId) {
    await interaction.reply({
      content: '`/pomodoro` can only be used inside a server channel.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const subcommand = interaction.options.getSubcommand();
  const actor = extractActorNames(interaction);
  const nowMs = deps.now ? deps.now() : Date.now();

  if (subcommand === 'start') {
    if (interaction.channel?.type === ChannelType.GuildAnnouncement) {
      await interaction.reply({
        content:
          'Pomodoro timers cannot be started in Announcement channels (Discord error 20022).',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const modeRaw = interaction.options.getString('mode') ?? 'solo';
    const mode: PomodoroMode = modeRaw === 'group' ? 'group' : 'solo';
    const preset = interaction.options.getString('preset');
    const rawGoal = interaction.options.getString('goal');

    if (rawGoal && rawGoal.trim().length > LIMITS.MAX_GOAL_LENGTH) {
      await interaction.reply({
        content: `Session goal must be at most ${LIMITS.MAX_GOAL_LENGTH} characters.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const sessionGoal = rawGoal ? clampSanitizedGoal(rawGoal) : null;

    if (preset === 'custom') {
      const modal = buildCustomPomodoroModal(mode, sessionGoal);
      await interaction.showModal(modal);
      return;
    }

    const rl = deps.rateLimiter.consume(
      'pomo_start',
      actor.userId,
      RATE_LIMITS.POMO_START,
    );
    if (!rl.allowed) {
      const waitSec = Math.ceil(rl.retryAfterMs / 1000);
      await interaction.reply({
        content: `Please wait ${waitSec}s before starting another Pomodoro.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    await interaction.deferReply(
      mode === 'solo' ? { flags: MessageFlags.Ephemeral } : undefined,
    );

    let workMinutes: number;
    let shortBreakMinutes: number;
    let longBreakMinutes: number;
    let totalCycles: number;

    if (
      preset &&
      Object.prototype.hasOwnProperty.call(POMODORO_PRESETS, preset)
    ) {
      const p = POMODORO_PRESETS[preset as PomodoroPresetKey];
      workMinutes = p.work;
      shortBreakMinutes = p.shortBreak;
      longBreakMinutes = p.longBreak;
      totalCycles = p.cycles;
    } else {
      const settings = await getGuildSettings(deps.db, interaction.guildId);
      workMinutes = settings.default_work_min;
      shortBreakMinutes = settings.default_short_break_min;
      longBreakMinutes = settings.default_long_break_min;
      totalCycles = LIMITS.DEFAULT_CYCLES;
    }

    const created = await createPomodoro(deps.db, {
      guildId: interaction.guildId,
      channelId: interaction.channelId,
      hostUserId: actor.userId,
      hostUsername: actor.username,
      hostDisplayName: actor.displayName,
      mode,
      sessionGoal,
      workMinutes,
      shortBreakMinutes,
      longBreakMinutes,
      totalCycles,
      nowMs,
    });

    if (!created.ok) {
      const msg =
        created.reason === 'already_in_pomodoro'
          ? 'You already have an active Pomodoro session! Stop or finish it first.'
          : 'There is already an active Group Pomodoro lobby in this channel! Click **Join** or use `/pomodoro join`.';
      await interaction.editReply({ content: msg });
      return;
    }

    await closeVcSessionsOnPomodoroAction(
      deps,
      actor.userId,
      nowMs,
      interaction.channelId,
    );
    deps.timerManager.registerTimer(created.pomodoro);

    const startNudge = await resolveStartNudgeContent(
      deps,
      actor.userId,
      nowMs,
    );
    const names = new Map<string, string>([
      [actor.userId, actor.displayName],
    ]);
    const embed = buildPomodoroEmbed(created.pomodoro, names);
    const components = buildPomodoroActionRows(created.pomodoro);

    const replyMsg = await interaction.editReply({
      ...(startNudge ? { content: startNudge } : {}),
      embeds: [embed],
      components,
    });

    if (mode === 'group' && replyMsg && typeof replyMsg.id === 'string') {
      await setPomodoroMessageId(
        deps.db,
        created.pomodoro.pomodoro_id,
        replyMsg.id,
      );
    }
    return;
  }

  if (subcommand === 'join') {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const requestedId = interaction.options.getInteger('pomodoro_id');
    const target =
      requestedId !== null
        ? await getPomodoroById(deps.db, requestedId)
        : await findChannelActiveGroupPomodoro(deps.db, interaction.channelId);

    if (!target || target.guild_id !== interaction.guildId) {
      await interaction.editReply({
        content: 'No active Group Pomodoro lobby found to join.',
      });
      return;
    }

    if (target.mode === 'solo') {
      await interaction.editReply({
        content: 'You cannot join a solo Pomodoro session.',
      });
      return;
    }

    const joined = await joinGroupPomodoro(
      deps.db,
      target.pomodoro_id,
      actor.userId,
      actor.username,
      actor.displayName,
    );

    if (!joined.ok) {
      const reasonMessages: Record<typeof joined.reason, string> = {
        not_found: 'That Pomodoro session no longer exists.',
        not_group: 'You cannot join a solo Pomodoro session.',
        not_active: 'That Pomodoro session has already ended.',
        already_in_pomodoro:
          'You already have another active Pomodoro session! Stop it before joining.',
        already_joined: 'You are already a participant in this Group Pomodoro.',
        conflict: 'Could not join due to a concurrent update; please try again.',
      };
      await interaction.editReply({ content: reasonMessages[joined.reason] });
      return;
    }

    await closeVcSessionsOnPomodoroAction(
      deps,
      actor.userId,
      nowMs,
      joined.pomodoro.channel_id,
    );

    if (joined.pomodoro.message_id) {
      deps.notifications.scheduleEmbedEdit(
        joined.pomodoro.pomodoro_id,
        joined.pomodoro.channel_id,
        joined.pomodoro.message_id,
        () => ({
          embeds: [buildPomodoroEmbed(joined.pomodoro)],
          components: buildPomodoroActionRows(joined.pomodoro),
        }),
      );
    }

    await interaction.editReply({
      content: `Joined Group Pomodoro #${joined.pomodoro.pomodoro_id}!`,
    });
    return;
  }

  if (subcommand === 'stop') {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const target = await findGuildActivePomodoro(
      deps,
      actor.userId,
      interaction.guildId,
      interaction.channelId,
    );

    if (!target) {
      await interaction.editReply({
        content: 'No active Pomodoro session found for you or this channel.',
      });
      return;
    }

    if (target.host_user_id !== actor.userId && !isGuildAdmin(interaction)) {
      await interaction.editReply({
        content:
          'Only the session host or a server administrator can stop this Pomodoro.',
      });
      return;
    }

    const result = await deps.timerManager.stopPomodoro(
      target.pomodoro_id,
      nowMs,
    );
    if (!result.stopped || !result.pomodoro) {
      await interaction.editReply({
        content: 'This Pomodoro session has already ended.',
      });
      return;
    }

    if (result.pomodoro.mode === 'group' && result.pomodoro.message_id) {
      await deps.notifications.editChannelMessage(
        result.pomodoro.channel_id,
        result.pomodoro.message_id,
        {
          embeds: [buildPomodoroEmbed(result.pomodoro)],
          components: buildPomodoroActionRows(result.pomodoro),
        },
      );
    }

    const content = formatStopSummaryContent(
      deps,
      result.pomodoro.pomodoro_id,
      actor.userId,
      result.creditedMinutes,
      result.progressions,
    );

    await interaction.editReply({
      content,
      components: buildPomodoroActionRows(result.pomodoro),
    });
    return;
  }

  if (subcommand === 'restore') {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const requestedId = interaction.options.getInteger('pomodoro_id');
    let target: ActivePomodoroRow | null;
    if (requestedId !== null) {
      const found = await getPomodoroById(deps.db, requestedId);
      target =
        found && found.guild_id === interaction.guildId ? found : null;
    } else {
      target = await findLatestCancelledPomodoroForUserOrChannel(
        deps.db,
        interaction.guildId,
        actor.userId,
        interaction.channelId,
      );
    }

    if (!target) {
      await interaction.editReply({
        content: 'No cancelled Pomodoro session found to restore.',
      });
      return;
    }

    if (target.host_user_id !== actor.userId && !isGuildAdmin(interaction)) {
      await interaction.editReply({
        content:
          'Only the session host or a server administrator can restore this Pomodoro.',
      });
      return;
    }

    if (target.status !== 'cancelled') {
      await interaction.editReply({
        content:
          target.status === 'completed' || target.status === 'expired_stale'
            ? 'This Pomodoro session has already ended.'
            : 'This Pomodoro session is not cancelled.',
      });
      return;
    }

    const result = await deps.timerManager.restorePomodoro(
      target.pomodoro_id,
      nowMs,
    );
    if (!result.restored || !result.pomodoro) {
      const reasonMessages: Record<
        NonNullable<typeof result.reason>,
        string
      > = {
        not_found: 'This Pomodoro session no longer exists.',
        not_cancelled: 'This Pomodoro session is not cancelled.',
        already_in_pomodoro:
          'Someone in this Pomodoro already has an active session! Stop or finish it first.',
        channel_group_exists:
          'There is already an active Group Pomodoro lobby in this channel!',
        conflict:
          'Could not restore due to a concurrent update; please try again.',
      };
      await interaction.editReply({
        content: result.reason
          ? reasonMessages[result.reason]
          : 'Could not restore this Pomodoro session.',
      });
      return;
    }

    const restored = result.pomodoro;
    const participantIds =
      restored.participants.length > 0
        ? restored.participants
        : [restored.host_user_id];
    for (const uid of participantIds) {
      await closeVcSessionsOnPomodoroAction(
        deps,
        uid,
        nowMs,
        restored.channel_id,
      );
    }

    if (restored.mode === 'group' && restored.message_id) {
      await deps.notifications.editChannelMessage(
        restored.channel_id,
        restored.message_id,
        {
          embeds: [buildPomodoroEmbed(restored)],
          components: buildPomodoroActionRows(restored),
        },
      );
    }

    await interaction.editReply({
      content: `▶️ Restored Pomodoro #${restored.pomodoro_id} — continuing Cycle **${restored.cycle_number}/${restored.total_cycles}** from where it stopped.`,
      embeds: [buildPomodoroEmbed(restored)],
      components: buildPomodoroActionRows(restored),
    });
    return;
  }

  if (subcommand === 'status') {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    await ensureUser(deps.db, actor.userId, actor.username, actor.displayName);

    const target = await findGuildActivePomodoro(
      deps,
      actor.userId,
      interaction.guildId,
      interaction.channelId,
    );

    if (!target) {
      await interaction.editReply({
        content: 'No active Pomodoro session found for you or this channel.',
      });
      return;
    }

    await interaction.editReply({
      embeds: [buildPomodoroEmbed(target)],
    });
  }
}
