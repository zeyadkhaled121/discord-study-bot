import {
  ChannelType,
  MessageFlags,
  type ButtonInteraction,
  type ModalSubmitInteraction,
} from 'discord.js';
import {
  LIMITS,
  RATE_LIMITS,
} from '../../config/constants.js';
import {
  createPomodoro,
  getPomodoroById,
  joinGroupPomodoro,
  leaveGroupPomodoro,
  pausePomodoro,
  resumePomodoro,
  setPomodoroMessageId,
} from '../../db/repositories/pomodoroRepo.js';
import type { PomodoroMode } from '../../db/repositories/types.js';
import type { BotDeps } from '../commands/index.js';
import {
  clampSanitizedGoal,
  closeVcSessionsOnPomodoroAction,
  extractActorNames,
  formatStopSummaryContent,
  isGuildAdmin,
  resolveStartNudgeContent,
} from '../commands/pomodoro.js';
import { buildPomodoroActionRows, buildPomodoroEmbed } from '../embeds.js';

function parseStrictPositiveInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const num = Number(trimmed);
  return Number.isSafeInteger(num) ? num : null;
}

export async function handlePomodoroButton(
  interaction: ButtonInteraction,
  deps: BotDeps,
): Promise<void> {
  const parts = interaction.customId.split(':');
  if (parts.length !== 3 || parts[0] !== 'pomo') {
    return;
  }

  const action = parts[1];
  const pomodoroId = Number(parts[2]);
  if (!Number.isInteger(pomodoroId) || pomodoroId <= 0) {
    await interaction.reply({
      content: 'Invalid Pomodoro button reference.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const actor = extractActorNames(interaction);
  const nowMs = deps.now ? deps.now() : Date.now();
  const isCancelledSessionAction =
    action === 'restore' || action === 'resume' || action === 'eliminate';

  const rl = deps.rateLimiter.consume(
    isCancelledSessionAction ? 'pomo_restore' : 'pomo_button',
    actor.userId,
    RATE_LIMITS.POMO_BUTTON,
  );
  if (!rl.allowed) {
    await interaction.reply({
      content: 'Slow down! Please wait a couple of seconds before clicking again.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const current = await getPomodoroById(deps.db, pomodoroId);
  if (
    !current ||
    !interaction.guildId ||
    current.guild_id !== interaction.guildId
  ) {
    await interaction.reply({
      content: 'This Pomodoro session no longer exists.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (action === 'join') {
    if (current.mode !== 'group') {
      await interaction.reply({
        content: 'You cannot join a solo Pomodoro session.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const joined = await joinGroupPomodoro(
      deps.db,
      pomodoroId,
      actor.userId,
      actor.username,
      actor.displayName,
    );

    if (!joined.ok) {
      const messages: Record<typeof joined.reason, string> = {
        not_found: 'Pomodoro session not found.',
        not_group: 'You cannot join a solo Pomodoro session.',
        not_active: 'This Pomodoro session has already ended.',
        already_in_pomodoro:
          'You already have another active Pomodoro session! Stop it first.',
        already_joined: 'You have already joined this Group Pomodoro.',
        conflict: 'Concurrent update conflict; please click Join again.',
      };
      await interaction.reply({
        content: messages[joined.reason],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    await closeVcSessionsOnPomodoroAction(
      deps,
      actor.userId,
      nowMs,
      joined.pomodoro.channel_id,
    );
    await interaction.deferUpdate();

    const messageId = joined.pomodoro.message_id ?? interaction.message?.id;
    if (messageId) {
      deps.notifications.scheduleEmbedEdit(
        joined.pomodoro.pomodoro_id,
        joined.pomodoro.channel_id,
        messageId,
        () => ({
          embeds: [buildPomodoroEmbed(joined.pomodoro)],
          components: buildPomodoroActionRows(joined.pomodoro),
        }),
      );
    }
    return;
  }

  if (action === 'leave') {
    const left = await leaveGroupPomodoro(deps.db, pomodoroId, actor.userId);
    if (!left.ok) {
      const messages: Record<typeof left.reason, string> = {
        not_found: 'Pomodoro session not found.',
        not_group: 'Solo Pomodoro sessions cannot be left; use Stop.',
        not_active: 'This Pomodoro session has already ended.',
        host_cannot_leave:
          'As the host, you cannot leave this Group Pomodoro. Use **Stop** instead.',
        not_participant: 'You are not currently in this Group Pomodoro.',
        conflict: 'Concurrent update conflict; please click Leave again.',
      };
      await interaction.reply({
        content: messages[left.reason],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    await interaction.deferUpdate();
    const messageId = left.pomodoro.message_id ?? interaction.message?.id;
    if (messageId) {
      deps.notifications.scheduleEmbedEdit(
        left.pomodoro.pomodoro_id,
        left.pomodoro.channel_id,
        messageId,
        () => ({
          embeds: [buildPomodoroEmbed(left.pomodoro)],
          components: buildPomodoroActionRows(left.pomodoro),
        }),
      );
    }
    return;
  }

  if (action === 'pause') {
    if (current.host_user_id !== actor.userId && !isGuildAdmin(interaction)) {
      await interaction.reply({
        content:
          'Only the session host or a server administrator can pause or resume this Pomodoro.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (current.status !== 'running' && current.status !== 'paused') {
      await interaction.reply({
        content: 'This Pomodoro session has already ended.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const updated =
      current.status === 'running'
        ? await pausePomodoro(deps.db, pomodoroId, nowMs)
        : await resumePomodoro(deps.db, pomodoroId, nowMs);

    if (!updated) {
      await interaction.reply({
        content: 'Could not update Pomodoro state; please try again.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (updated.status === 'paused') {
      deps.timerManager.unregisterTimer(updated.pomodoro_id);
    } else {
      const participantIds =
        updated.participants.length > 0
          ? updated.participants
          : [updated.host_user_id];
      for (const uid of participantIds) {
        await closeVcSessionsOnPomodoroAction(
          deps,
          uid,
          nowMs,
          updated.channel_id,
        );
      }
      deps.timerManager.registerTimer(updated);
    }

    if (updated.mode === 'solo') {
      await interaction.update({
        embeds: [buildPomodoroEmbed(updated)],
        components: buildPomodoroActionRows(updated),
      });
      return;
    }

    await interaction.deferUpdate();
    const messageId = updated.message_id ?? interaction.message?.id;
    if (messageId) {
      deps.notifications.scheduleEmbedEdit(
        updated.pomodoro_id,
        updated.channel_id,
        messageId,
        () => ({
          embeds: [buildPomodoroEmbed(updated)],
          components: buildPomodoroActionRows(updated),
        }),
      );
    }
    return;
  }

  if (action === 'eliminate') {
    if (current.host_user_id !== actor.userId && !isGuildAdmin(interaction)) {
      await interaction.reply({
        content:
          'Only the session host or a server administrator can eliminate this Pomodoro.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (current.status !== 'cancelled') {
      await interaction.reply({
        content:
          current.status === 'completed' || current.status === 'expired_stale'
            ? 'This Pomodoro session has already ended.'
            : 'This Pomodoro session is still active; stop it before eliminating it.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const result = await deps.timerManager.eliminatePomodoro(pomodoroId);
    if (!result.eliminated || !result.pomodoro) {
      const messages: Record<
        NonNullable<typeof result.reason>,
        string
      > = {
        not_found: 'This Pomodoro session no longer exists.',
        not_cancelled:
          'This Pomodoro session could not be eliminated because it is no longer cancelled.',
      };
      await interaction.reply({
        content: result.reason
          ? messages[result.reason]
          : 'Could not eliminate this Pomodoro session.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const eliminated = result.pomodoro;
    const content = `🗑️ Pomodoro #${eliminated.pomodoro_id} eliminated forever — this session can no longer be restored.`;

    await interaction.update({
      content,
      embeds: [],
      components: [],
    });

    if (
      eliminated.mode === 'group' &&
      eliminated.message_id &&
      eliminated.message_id !== interaction.message?.id
    ) {
      await deps.notifications.editChannelMessage(
        eliminated.channel_id,
        eliminated.message_id,
        {
          content,
          embeds: [],
          components: [],
        },
      );
    }
    return;
  }

  if (isCancelledSessionAction) {
    if (current.host_user_id !== actor.userId && !isGuildAdmin(interaction)) {
      await interaction.reply({
        content:
          'Only the session host or a server administrator can restore this Pomodoro.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (current.status !== 'cancelled') {
      await interaction.reply({
        content:
          current.status === 'completed' || current.status === 'expired_stale'
            ? 'This Pomodoro session has already ended.'
            : 'This Pomodoro session is already active.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const result = await deps.timerManager.restorePomodoro(pomodoroId, nowMs);
    if (!result.restored || !result.pomodoro) {
      const messages: Record<
        NonNullable<typeof result.reason>,
        string
      > = {
        not_found: 'This Pomodoro session no longer exists.',
        not_cancelled: 'This Pomodoro session is not cancelled.',
        already_in_pomodoro:
          'Someone in this Pomodoro already has an active session! Stop or finish it first.',
        channel_group_exists:
          'There is already an active Group Pomodoro lobby in this channel!',
        conflict: 'Could not restore due to a concurrent update; please click Resume Cycle again.',
      };
      await interaction.reply({
        content: result.reason
          ? messages[result.reason]
          : 'Could not restore this Pomodoro session.',
        flags: MessageFlags.Ephemeral,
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

    if (restored.mode === 'solo') {
      await interaction.update({
        embeds: [buildPomodoroEmbed(restored)],
        components: buildPomodoroActionRows(restored),
      });
      return;
    }

    await interaction.deferUpdate();
    const messageId = restored.message_id ?? interaction.message?.id;
    if (messageId) {
      await deps.notifications.editChannelMessage(
        restored.channel_id,
        messageId,
        {
          embeds: [buildPomodoroEmbed(restored)],
          components: buildPomodoroActionRows(restored),
        },
      );
    }
    return;
  }

  if (action === 'stop') {
    if (current.host_user_id !== actor.userId && !isGuildAdmin(interaction)) {
      await interaction.reply({
        content:
          'Only the session host or a server administrator can stop this Pomodoro.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const result = await deps.timerManager.stopPomodoro(pomodoroId, nowMs);
    if (!result.stopped || !result.pomodoro) {
      await interaction.reply({
        content: 'This Pomodoro session has already ended.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (result.pomodoro.mode === 'solo') {
      await interaction.update({
        embeds: [buildPomodoroEmbed(result.pomodoro)],
        components: buildPomodoroActionRows(result.pomodoro),
      });
    } else {
      await interaction.deferUpdate();
      const messageId = result.pomodoro.message_id ?? interaction.message?.id;
      if (messageId) {
        await deps.notifications.editChannelMessage(
          result.pomodoro.channel_id,
          messageId,
          {
            embeds: [buildPomodoroEmbed(result.pomodoro)],
            components: buildPomodoroActionRows(result.pomodoro),
          },
        );
      }
    }

    if (
      result.progressions &&
      result.progressions.length > 0 &&
      typeof interaction.followUp === 'function'
    ) {
      const followUpContent = formatStopSummaryContent(
        deps,
        result.pomodoro.pomodoro_id,
        actor.userId,
        result.creditedMinutes,
        result.progressions,
      );
      await interaction.followUp({
        content: followUpContent,
        flags: MessageFlags.Ephemeral,
      });
    }
  }
}

export async function handlePomodoroModal(
  interaction: ModalSubmitInteraction,
  deps: BotDeps,
): Promise<void> {
  if (!interaction.guildId || !interaction.channelId) {
    await interaction.reply({
      content: 'Custom Pomodoros can only be started inside a server channel.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (interaction.channel?.type === ChannelType.GuildAnnouncement) {
    await interaction.reply({
      content:
        'Pomodoro timers cannot be started in Announcement channels (Discord error 20022).',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const modeRaw = interaction.customId.split(':')[2];
  const mode: PomodoroMode = modeRaw === 'group' ? 'group' : 'solo';

  const workMinutes = parseStrictPositiveInt(
    interaction.fields.getTextInputValue('work_minutes'),
  );
  const shortBreakMinutes = parseStrictPositiveInt(
    interaction.fields.getTextInputValue('short_break_minutes'),
  );
  const longBreakMinutes = parseStrictPositiveInt(
    interaction.fields.getTextInputValue('long_break_minutes'),
  );
  const totalCycles = parseStrictPositiveInt(
    interaction.fields.getTextInputValue('total_cycles'),
  );

  let rawGoal = '';
  try {
    rawGoal = interaction.fields.getTextInputValue('goal') ?? '';
  } catch {
    rawGoal = '';
  }

  if (
    workMinutes === null ||
    workMinutes < LIMITS.MIN_WORK_MIN ||
    workMinutes > LIMITS.MAX_WORK_MIN
  ) {
    await interaction.reply({
      content: `Focus minutes must be a whole number between ${LIMITS.MIN_WORK_MIN} and ${LIMITS.MAX_WORK_MIN}.`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (
    shortBreakMinutes === null ||
    shortBreakMinutes < LIMITS.MIN_SHORT_BREAK_MIN ||
    shortBreakMinutes > LIMITS.MAX_SHORT_BREAK_MIN
  ) {
    await interaction.reply({
      content: `Short break minutes must be a whole number between ${LIMITS.MIN_SHORT_BREAK_MIN} and ${LIMITS.MAX_SHORT_BREAK_MIN}.`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (
    longBreakMinutes === null ||
    longBreakMinutes < LIMITS.MIN_LONG_BREAK_MIN ||
    longBreakMinutes > LIMITS.MAX_LONG_BREAK_MIN
  ) {
    await interaction.reply({
      content: `Long break minutes must be a whole number between ${LIMITS.MIN_LONG_BREAK_MIN} and ${LIMITS.MAX_LONG_BREAK_MIN}.`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (
    totalCycles === null ||
    totalCycles < LIMITS.MIN_CYCLES ||
    totalCycles > LIMITS.MAX_CYCLES
  ) {
    await interaction.reply({
      content: `Cycles must be a whole number between ${LIMITS.MIN_CYCLES} and ${LIMITS.MAX_CYCLES}.`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (rawGoal.trim().length > LIMITS.MAX_GOAL_LENGTH) {
    await interaction.reply({
      content: `Session goal must be at most ${LIMITS.MAX_GOAL_LENGTH} characters.`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const sessionGoal = clampSanitizedGoal(rawGoal);

  const actor = extractActorNames(interaction);
  const nowMs = deps.now ? deps.now() : Date.now();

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
  const replyMsg = await interaction.editReply({
    ...(startNudge ? { content: startNudge } : {}),
    embeds: [buildPomodoroEmbed(created.pomodoro, names)],
    components: buildPomodoroActionRows(created.pomodoro),
  });

  if (mode === 'group' && replyMsg && typeof replyMsg.id === 'string') {
    await setPomodoroMessageId(
      deps.db,
      created.pomodoro.pomodoro_id,
      replyMsg.id,
    );
  }
}
