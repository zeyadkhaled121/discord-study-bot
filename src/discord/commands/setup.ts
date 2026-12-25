import {
  ChannelType,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
} from 'discord.js';
import { LIMITS } from '../../config/constants.js';
import {
  getGuildSettings,
  upsertGuildSettings,
} from '../../db/repositories/guildRepo.js';
import type { GuildSettingsRow } from '../../db/repositories/types.js';
import type { BotDeps } from './index.js';
import { isGuildAdmin } from './pomodoro.js';

export const setupCommandData = new SlashCommandBuilder()
  .setName('setup')
  .setDescription('Configure study channels, voice tracking, and timer defaults')
  .setDMPermission(false)
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
  .addChannelOption((opt) =>
    opt
      .setName('pomodoro_channel')
      .setDescription('Channel for Pomodoro fallback notifications')
      .addChannelTypes(ChannelType.GuildText),
  )
  .addChannelOption((opt) =>
    opt
      .setName('wins_channel')
      .setDescription('Channel for opt-in study wins')
      .addChannelTypes(ChannelType.GuildText),
  )
  .addChannelOption((opt) =>
    opt
      .setName('study_vc')
      .setDescription('Add a voice channel for VC study auto-tracking')
      .addChannelTypes(ChannelType.GuildVoice),
  )
  .addChannelOption((opt) =>
    opt
      .setName('remove_vc')
      .setDescription('Remove a voice channel from VC study auto-tracking')
      .addChannelTypes(ChannelType.GuildVoice),
  )
  .addBooleanOption((opt) =>
    opt
      .setName('clear_vcs')
      .setDescription('Clear all tracked study voice channels'),
  )
  .addBooleanOption((opt) =>
    opt
      .setName('allow_vc_tracking')
      .setDescription('Enable or disable VC auto-tracking'),
  )
  .addBooleanOption((opt) =>
    opt
      .setName('pause_on_deafen')
      .setDescription('Pause/close VC tracking when user deafens'),
  )
  .addIntegerOption((opt) =>
    opt
      .setName('cycles_before_long_break')
      .setDescription('Number of focus cycles before a long break (1–8)')
      .setMinValue(LIMITS.MIN_CYCLES)
      .setMaxValue(LIMITS.MAX_CYCLES),
  );

export async function handleSetupCommand(
  interaction: ChatInputCommandInteraction,
  deps: BotDeps,
): Promise<void> {
  if (!interaction.guildId) {
    await interaction.reply({
      content: '`/setup` can only be used inside a server.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (!isGuildAdmin(interaction)) {
    await interaction.reply({
      content:
        'You need **Administrator** or **Manage Server** permission to run `/setup`.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const pomodoroChannel = interaction.options.getChannel('pomodoro_channel');
  const winsChannel = interaction.options.getChannel('wins_channel');
  const studyVc = interaction.options.getChannel('study_vc');
  const removeVc = interaction.options.getChannel('remove_vc');
  const clearVcs = interaction.options.getBoolean('clear_vcs');
  const allowVcTracking = interaction.options.getBoolean('allow_vc_tracking');
  const pauseOnDeafen = interaction.options.getBoolean('pause_on_deafen');
  const cyclesBeforeLongBreak = interaction.options.getInteger(
    'cycles_before_long_break',
  );

  if (
    pomodoroChannel?.type === ChannelType.GuildAnnouncement ||
    winsChannel?.type === ChannelType.GuildAnnouncement
  ) {
    await interaction.reply({
      content:
        'Announcement channels cannot be configured as study/wins channels (Discord error 20022).',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (
    studyVc?.type === ChannelType.GuildStageVoice ||
    removeVc?.type === ChannelType.GuildStageVoice
  ) {
    await interaction.reply({
      content:
        'Stage voice channels are excluded from VC auto-tracking. Choose a standard Voice channel.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (
    cyclesBeforeLongBreak !== null &&
    (!Number.isInteger(cyclesBeforeLongBreak) ||
      cyclesBeforeLongBreak < LIMITS.MIN_CYCLES ||
      cyclesBeforeLongBreak > LIMITS.MAX_CYCLES)
  ) {
    await interaction.reply({
      content: `\`cycles_before_long_break\` must be between ${LIMITS.MIN_CYCLES} and ${LIMITS.MAX_CYCLES}.`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const current = await getGuildSettings(deps.db, interaction.guildId);
  const patch: Partial<
    Omit<GuildSettingsRow, 'guild_id' | 'created_at' | 'updated_at'>
  > = {};

  if (pomodoroChannel) {
    patch.pomodoro_channel_id = pomodoroChannel.id;
  }
  if (winsChannel) {
    patch.wins_channel_id = winsChannel.id;
  }

  if (clearVcs === true || studyVc || removeVc) {
    let nextVcs = clearVcs === true ? [] : [...current.study_vc_channel_ids];
    if (studyVc && !nextVcs.includes(studyVc.id)) {
      nextVcs.push(studyVc.id);
    }
    if (removeVc) {
      nextVcs = nextVcs.filter((id) => id !== removeVc.id);
    }
    patch.study_vc_channel_ids = nextVcs;
  }

  if (allowVcTracking !== null) {
    patch.allow_vc_tracking = allowVcTracking ? 1 : 0;
  }
  if (pauseOnDeafen !== null) {
    patch.pause_on_deafen = pauseOnDeafen ? 1 : 0;
  }
  if (cyclesBeforeLongBreak !== null) {
    patch.cycles_before_long_break = cyclesBeforeLongBreak;
  }

  const updated = await upsertGuildSettings(deps.db, interaction.guildId, patch);

  const vcList =
    updated.study_vc_channel_ids.length > 0
      ? updated.study_vc_channel_ids.map((id) => `<#${id}>`).join(', ')
      : 'None';

  await interaction.editReply({
    content: [
      '✅ **Server Study Settings Updated**',
      `• Pomodoro Channel: ${updated.pomodoro_channel_id ? `<#${updated.pomodoro_channel_id}>` : 'Not set'}`,
      `• Wins Channel: ${updated.wins_channel_id ? `<#${updated.wins_channel_id}>` : 'Not set'}`,
      `• Tracked Study VCs: ${vcList}`,
      `• VC Tracking Enabled: ${updated.allow_vc_tracking === 1 ? 'Yes' : 'No'}`,
      `• Pause on Deafen: ${updated.pause_on_deafen === 1 ? 'Yes' : 'No'}`,
      `• Cycles Before Long Break: ${updated.cycles_before_long_break}`,
    ].join('\n'),
  });
}
